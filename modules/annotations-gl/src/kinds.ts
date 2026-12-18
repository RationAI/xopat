/**
 * Shape kinds.
 *
 * A kind is everything the module needs to know about one type of annotation:
 * how untrusted input becomes rings, how it is edited, measured and serialized.
 * Every kind renders through the same three GPU passes (fill, stroke, marker),
 * chosen by its `base`; a kind shapes its picture by the rings it derives and
 * by optional decoration segments — it never ships a shader.
 *
 * The ten built-in kinds are ordinary descriptors with fixed codes 1–10.
 * Further kinds get the next free code (up to 255) for the lifetime of the
 * page: files persist the kind `id`, never the code.
 *
 * Pure: no DOM, no globals — unit-testable in Node.
 */
import type {AnnotationRecord, EllipseParams, RectParams, TextParams} from "./types";
import {Shape} from "./types";
import type {Ring} from "./geometry";
import {
    areaEvenOdd, boundsOfRings, dedupeRing, distToRingSq, ellipseFromRing, ellipseRing, isFiniteRing, outlineDeviation,
    pointInRing, pointInRingsEvenOdd, rectFromRing, rectRing, ringLength, textRing, translateRing, vertexAngle,
} from "./geometry";

/** `area`: closed rings with a fill. `path`: open stroke. `marker`: a screen-constant dot. `text` is built-in only. */
export type KindBase = "area" | "path" | "marker" | "text";

export interface KindGeometry {
    rings: ArrayLike<number>[];
    /** Numbers in `paramLayout` order. */
    params?: ArrayLike<number>;
}

export interface KindHandle {
    kind: "vertex" | "mid" | "rect" | "ellipse" | "custom";
    ring: number;
    index: number;
    x: number;
    y: number;
    /** Free for a kind's own `handles`/`drag` pair. */
    data?: unknown;
}

export interface KindMetrics {
    areaPx?: number;
    perimeterPx?: number;
    lengthPx?: number;
    angleDeg?: number;
}

export type KindRecord = Pick<AnnotationRecord, "type" | "rings" | "params">;

export interface ShapeKind {
    /** Persisted name (the native format's `factoryID`). Lower-case, `[a-z0-9_-]`, at most 64 characters. */
    id: string;
    base: KindBase;
    /** Phosphor icon class, e.g. `ph-circle`. */
    icon?: string;
    /** Translation key of the title; defaults to the module's `shape.<id>`. */
    titleKey?: string;
    /** Keep every ring (even-odd for `area`). Otherwise only the first ring counts. */
    multiRing?: boolean;
    /**
     * Names of the numeric parameters (at most 6). A kind with parameters derives
     * its rings from them and must implement `normalize`.
     */
    paramLayout?: string[];
    /** Fewest vertices of a ring (vertex kinds). Defaults: 3 for `area`, 2 for `path`. */
    minVertices?: number;
    /** Whether vertices may be inserted/removed while editing. Default: true for vertex kinds. */
    insertable?: boolean;
    /** Validate untrusted input and derive the rings. Return null to reject. */
    normalize?(rec: KindRecord): KindGeometry | null;
    /**
     * Parameters read back from an outline, for a format that stores this kind
     * only as its outline plus a hint naming the kind. Any guess will do: it is
     * kept only when its outline matches the stored one (see `shapeFromOutline`).
     */
    fit?(rings: Ring[]): Record<string, number> | null;
    /** Extra stroke segments `[x0,y0,x1,y1, …]` in image pixels (arrow head, angle arc). */
    segments?(rings: ArrayLike<number>[]): number[];
    handles?(rec: AnnotationRecord): KindHandle[];
    drag?(rec: AnnotationRecord, handle: KindHandle, p: {x: number; y: number}): AnnotationRecord;
    translate?(rec: AnnotationRecord, dx: number, dy: number): AnnotationRecord;
    metrics?(rings: Ring[]): KindMetrics;
    /** False: no default measurement label (an arrow's length means nothing). */
    measured?: boolean;
    /** Scripting geometry. Default: the parameters by name, else `{points}` / `{rings}`. */
    wire?: {
        to(rec: KindRecord): Record<string, unknown>;
        from(o: any): Omit<KindRecord, "type"> | null;
    };
}

export interface RegisteredKind extends ShapeKind {
    readonly code: number;
    readonly builtin: boolean;
}

const fin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
export const MAX_VERTICES = 1_000_000;
const MAX_PARAMS = 6;
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const isVertexKind = (k: ShapeKind) => !k.paramLayout?.length && (k.base === "area" || k.base === "path");
export const minVerticesOf = (k: ShapeKind) => k.minVertices ?? (k.base === "area" ? 3 : 2);

/** Rings of a vertex kind from untrusted input. */
export function normalizeRings(rec: KindRecord, o: {closed: boolean; multi: boolean; min: number}): number[][] | null {
    if (!Array.isArray(rec.rings) || !rec.rings.length) return null;
    const rings: number[][] = [];
    let total = 0;
    for (const r of o.multi ? rec.rings : rec.rings.slice(0, 1)) {
        if (!isFiniteRing(r)) return null;
        const d = dedupeRing(r, o.closed);
        total += d.length;
        if (total > MAX_VERTICES * 2) return null;
        if ((d.length >> 1) < o.min) {
            // A degenerate ring of a multi-ring shape is dropped; otherwise the shape is rejected.
            if (o.multi) continue;
            return null;
        }
        rings.push(d);
    }
    return rings.length ? rings : null;
}

/** Parameters object → numbers in layout order, or null when one is not finite. */
export function packParams(layout: string[], p: any): number[] | null {
    if (!p || typeof p !== "object") return null;
    const out: number[] = [];
    for (const k of layout) {
        if (!fin(p[k])) return null;
        out.push(p[k]);
    }
    return out;
}

export function unpackParams(layout: string[], q: ArrayLike<number>): Record<string, number> {
    const out: Record<string, number> = {};
    layout.forEach((k, i) => { out[k] = q[i]; });
    return out;
}

// ------------------------------------------------------------------ dispatch with defaults

export function normalizeKind(k: ShapeKind, rec: KindRecord): KindGeometry | null {
    if (k.normalize) {
        const g = k.normalize(rec);
        if (!g || !Array.isArray(g.rings)) return null;
        let total = 0;
        for (const r of g.rings) {
            if (!r || r.length % 2 !== 0) return null;
            for (let i = 0; i < r.length; i++) if (!Number.isFinite(r[i])) return null;
            total += r.length;
        }
        if (total > MAX_VERTICES * 2 || (!total && k.base !== "text")) return null;
        if (g.params) {
            if (g.params.length > MAX_PARAMS) return null;
            for (let i = 0; i < g.params.length; i++) if (!Number.isFinite(g.params[i])) return null;
        }
        return g;
    }
    if (k.base === "marker") {
        const p: any = rec.params;
        const x = p && fin(p.x) ? p.x : rec.rings?.[0]?.[0];
        const y = p && fin(p.y) ? p.y : rec.rings?.[0]?.[1];
        return fin(x) && fin(y) ? {rings: [[x, y]], params: [x, y]} : null;
    }
    if (k.paramLayout?.length || k.base === "text") return null;
    const rings = normalizeRings(rec, {closed: k.base === "area", multi: !!k.multiRing, min: minVerticesOf(k)});
    return rings ? {rings} : null;
}

/**
 * A parametric kind (rect, ellipse, ...) recovered from the outline a format
 * stored, or null when the outline is not that shape: the caller then keeps the
 * plain geometry. Stored parameters win while they still describe the outline;
 * once another tool reshaped it the outline wins, refitted when it still is that
 * shape. A plain polygon is never turned into a shape without the hint.
 */
export function shapeFromOutline(k: RegisteredKind, rings: Ring[], params?: unknown): KindRecord | null {
    if (!k.paramLayout?.length || rings.length !== 1 || rings[0].length < 6) return null;
    const outline = dedupeRing(rings[0], true);
    const b = boundsOfRings([outline]);
    // Tolerant enough for a coarse sampling of a curve, far below any real reshape.
    const tol = Math.max(1, 0.02 * Math.hypot(b.maxX - b.minX, b.maxY - b.minY));
    for (const p of [params, k.fit?.([outline])]) {
        if (!p || typeof p !== "object") continue;
        const g = normalizeKind(k, {type: k.code, rings: [], params: p as any});
        if (g?.params && g.rings.length === 1 && outlineDeviation(g.rings[0], outline) <= tol) {
            return {type: k.code, rings: g.rings.map(r => Array.from(r)), params: paramsOfKind(k, g.params) as any};
        }
    }
    return null;
}

export function paramsOfKind(k: ShapeKind, q: ArrayLike<number>): Record<string, number> | undefined {
    const layout = k.paramLayout ?? (k.base === "marker" ? ["x", "y"] : undefined);
    return layout?.length ? unpackParams(layout, q) : undefined;
}

export function containsKind(k: ShapeKind, rings: Ring[], x: number, y: number, tol: number, pointRadius: number): boolean {
    const tol2 = tol * tol;
    const r0 = rings[0];
    if (!r0) return false;
    switch (k.base) {
        case "area":
            if (k.multiRing) {
                if (pointInRingsEvenOdd(x, y, rings)) return true;
                for (const r of rings) if (distToRingSq(x, y, r, true) <= tol2) return true;
                return false;
            }
            return pointInRing(x, y, r0) || distToRingSq(x, y, r0, true) <= tol2;
        case "path":
            for (const r of k.multiRing ? rings : [r0]) if (distToRingSq(x, y, r, false) <= tol2) return true;
            return false;
        case "marker": {
            const rr = tol + pointRadius;
            return (x - r0[0]) ** 2 + (y - r0[1]) ** 2 <= rr * rr;
        }
        case "text":
            return pointInRing(x, y, r0);
    }
    return false;
}

export function metricsOfKind(k: ShapeKind, rings: Ring[]): KindMetrics {
    if (!rings.length) return {};
    if (k.metrics) return k.metrics(rings);
    if (k.base === "area") {
        const used = k.multiRing ? rings : rings.slice(0, 1);
        let perimeter = 0;
        for (const r of used) perimeter += ringLength(r, true);
        return {areaPx: areaEvenOdd(used), perimeterPx: perimeter};
    }
    if (k.base === "path") {
        let len = 0;
        for (const r of k.multiRing ? rings : rings.slice(0, 1)) len += ringLength(r, false);
        return {lengthPx: len};
    }
    return {};
}

export function handlesOfKind(k: ShapeKind, rec: AnnotationRecord): KindHandle[] {
    let out: KindHandle[] = [];
    if (k.handles) {
        out = k.handles(rec);
    } else if (isVertexKind(k)) {
        const closed = k.base === "area";
        const canInsert = k.insertable !== false;
        rec.rings.forEach((r, ri) => {
            const n = r.length >> 1;
            for (let i = 0; i < n; i++) out.push({kind: "vertex", ring: ri, index: i, x: r[i * 2], y: r[i * 2 + 1]});
            if (!canInsert) return;
            const last = closed ? n : n - 1;
            for (let i = 0; i < last; i++) {
                const j = (i + 1) % n;
                out.push({kind: "mid", ring: ri, index: i, x: (r[i * 2] + r[j * 2]) / 2, y: (r[i * 2 + 1] + r[j * 2 + 1]) / 2});
            }
        });
    }
    // Vertex handles above mid handles when they overlap.
    return out.sort((p, q) => (p.kind === "mid" ? 0 : 1) - (q.kind === "mid" ? 0 : 1));
}

export function dragKind(k: ShapeKind, rec: AnnotationRecord, h: KindHandle, p: {x: number; y: number}): AnnotationRecord {
    if (h.kind === "vertex" && !k.drag) {
        const rings = rec.rings.map(r => r.slice());
        rings[h.ring][h.index * 2] = p.x;
        rings[h.ring][h.index * 2 + 1] = p.y;
        return {...rec, rings};
    }
    if (!k.drag) return rec;
    const out = k.drag(rec, h, p);
    // A parametric kind's outline follows its parameters: derive it here, so a
    // `drag` only has to move the parameters. A drag into an invalid shape is ignored.
    if (!k.paramLayout?.length || !k.normalize) return out;
    const g = normalizeKind(k, out);
    return g ? {...out, rings: g.rings.map(r => Array.from(r))} : rec;
}

export function translateKind(k: ShapeKind | undefined, rec: AnnotationRecord, dx: number, dy: number): AnnotationRecord {
    if (k?.translate) return k.translate(rec, dx, dy);
    const out: AnnotationRecord = {...rec, rings: rec.rings.map(r => translateRing(r, dx, dy))};
    const p: any = rec.params;
    if (p) {
        const q: any = {...p};
        if ("x" in q) { q.x += dx; q.y += dy; }
        if ("cx" in q) { q.cx += dx; q.cy += dy; }
        out.params = q;
    }
    return out;
}

const pairs = (flat: ArrayLike<number>): [number, number][] => {
    const out: [number, number][] = [];
    for (let i = 0; i + 1 < flat.length; i += 2) out.push([flat[i], flat[i + 1]]);
    return out;
};

function wirePoint(v: unknown): [number, number] | null {
    if (Array.isArray(v) && fin(v[0]) && fin(v[1])) return [v[0], v[1]];
    const o = v as any;
    if (o && typeof o === "object" && fin(o.x) && fin(o.y)) return [o.x, o.y];
    return null;
}

function wireRing(v: unknown): number[] | null {
    if (!Array.isArray(v)) return null;
    const out: number[] = [];
    for (const p of v) {
        const q = wirePoint(p);
        if (!q) return null;
        out.push(q[0], q[1]);
    }
    return out;
}

export function kindToWire(k: ShapeKind, rec: KindRecord): Record<string, unknown> {
    if (k.wire) return k.wire.to(rec);
    const p: any = rec.params || {};
    const r0 = rec.rings[0] || [];
    if (k.paramLayout?.length) {
        const out: Record<string, unknown> = {};
        for (const key of k.paramLayout) out[key] = p[key];
        return out;
    }
    if (k.base === "marker") return {x: p.x ?? r0[0], y: p.y ?? r0[1]};
    return k.multiRing ? {rings: rec.rings.map(pairs)} : {points: pairs(r0)};
}

export function kindFromWire(k: ShapeKind, g: unknown): Omit<KindRecord, "type"> | null {
    const o: any = Array.isArray(g) ? {points: g} : g;
    if (!o || typeof o !== "object") return null;
    if (k.wire) return k.wire.from(o);
    if (k.paramLayout?.length) {
        const params: Record<string, number> = {};
        for (const key of k.paramLayout) {
            if (!fin(o[key])) return null;
            params[key] = o[key];
        }
        return {rings: [], params: params as any};
    }
    if (k.base === "marker") return fin(o.x) && fin(o.y) ? {rings: [[o.x, o.y]], params: {x: o.x, y: o.y}} : null;
    if (k.multiRing) {
        if (!Array.isArray(o.rings)) return null;
        const rings: number[][] = [];
        for (const r of o.rings) {
            const flat = wireRing(r);
            if (!flat) return null;
            rings.push(flat);
        }
        return rings.length ? {rings} : null;
    }
    const flat = wireRing(o.points);
    return flat ? {rings: [flat]} : null;
}

// ------------------------------------------------------------------ built-in kinds

const DEG = Math.PI / 180;

function arrowHead(rings: ArrayLike<number>[]): number[] {
    const r = rings[0];
    if (!r || r.length < 4) return [];
    const n = r.length >> 1;
    const hx = r[n * 2 - 2], hy = r[n * 2 - 1], tx = r[n * 2 - 4], ty = r[n * 2 - 3];
    const len = Math.hypot(hx - tx, hy - ty);
    if (!(len > 0)) return [];
    const L = len * 0.15, a = Math.atan2(hy - ty, hx - tx), w = 25 * DEG;
    return [
        hx, hy, hx - L * Math.cos(a - w), hy - L * Math.sin(a - w),
        hx, hy, hx - L * Math.cos(a + w), hy - L * Math.sin(a + w),
    ];
}

function angleArc(rings: ArrayLike<number>[]): number[] {
    const r = rings[0];
    if (!r || r.length < 6) return [];
    const vx = r[2], vy = r[3];
    const a0 = Math.atan2(r[1] - vy, r[0] - vx);
    let d = Math.atan2(r[5] - vy, r[4] - vx) - a0;
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d < -Math.PI) d += 2 * Math.PI;
    const rad = 0.3 * Math.min(Math.hypot(r[0] - vx, r[1] - vy), Math.hypot(r[4] - vx, r[5] - vy));
    if (!(rad > 0)) return [];
    const out: number[] = [];
    const steps = 16;
    let px = vx + rad * Math.cos(a0), py = vy + rad * Math.sin(a0);
    for (let i = 1; i <= steps; i++) {
        const a = a0 + d * (i / steps);
        const qx = vx + rad * Math.cos(a), qy = vy + rad * Math.sin(a);
        out.push(px, py, qx, qy);
        px = qx; py = qy;
    }
    return out;
}

/** Two-point kinds keep the first and last vertex of whatever they are given. */
function normalizeEndpoints(rec: KindRecord): KindGeometry | null {
    const rings = normalizeRings(rec, {closed: false, multi: false, min: 2});
    if (!rings) return null;
    const r = rings[0];
    return {rings: [[r[0], r[1], r[r.length - 2], r[r.length - 1]]]};
}

const endpointsWire: ShapeKind["wire"] = {
    to: rec => {
        const r0 = rec.rings[0] || [];
        return {from: [r0[0], r0[1]], to: [r0[2], r0[3]]};
    },
    from: o => {
        const a = wirePoint(o.from) ?? wirePoint(o.points?.[0]), b = wirePoint(o.to) ?? wirePoint(o.points?.[1]);
        return a && b ? {rings: [[a[0], a[1], b[0], b[1]]]} : null;
    },
};

const BUILTIN: [number, ShapeKind][] = [
    [Shape.POLYGON, {id: "polygon", base: "area", icon: "ph-polygon"}],
    [Shape.POLYLINE, {id: "polyline", base: "path", icon: "ph-line-segments"}],
    [Shape.RECT, {
        id: "rect", base: "area", icon: "ph-rectangle", paramLayout: ["x", "y", "w", "h", "angle"],
        fit: rings => rectFromRing(rings[0]) as any,
        normalize(rec) {
            const p: any = rec.params;
            if (!p || !fin(p.x) || !fin(p.y) || !fin(p.w) || !fin(p.h)) return null;
            const q: RectParams = {x: p.x, y: p.y, w: p.w, h: p.h, angle: fin(p.angle) ? p.angle : 0};
            if (q.w < 0) { q.x += q.w; q.w = -q.w; }
            if (q.h < 0) { q.y += q.h; q.h = -q.h; }
            if (!(q.w > 0) || !(q.h > 0)) return null;
            return {rings: [rectRing(q)], params: [q.x, q.y, q.w, q.h, q.angle]};
        },
        handles(rec) {
            const r = rec.rings[0];
            const out: KindHandle[] = [];
            for (let i = 0; i < 4; i++) out.push({kind: "rect", ring: 0, index: i, x: r[i * 2], y: r[i * 2 + 1]});
            return out;
        },
        drag(rec, h, p) {
            const r = rec.rings[0];
            const q = rec.params as RectParams;
            const a = q.angle * DEG, ux = Math.cos(a), uy = Math.sin(a), vx = -uy, vy = ux;
            const opp = (h.index + 2) % 4;
            const fx = r[opp * 2], fy = r[opp * 2 + 1];
            const du = (p.x - fx) * ux + (p.y - fy) * uy;
            const dv = (p.x - fx) * vx + (p.y - fy) * vy;
            const x0 = fx + Math.min(du, 0) * ux + Math.min(dv, 0) * vx;
            const y0 = fy + Math.min(du, 0) * uy + Math.min(dv, 0) * vy;
            const params: RectParams = {x: x0, y: y0, w: Math.max(1e-3, Math.abs(du)), h: Math.max(1e-3, Math.abs(dv)), angle: q.angle};
            return {...rec, params, rings: [rectRing(params)]};
        },
        wire: {
            to: rec => {
                const p: any = rec.params || {};
                return {x: p.x, y: p.y, width: p.w, height: p.h, angle: p.angle || 0};
            },
            from: o => (!fin(o.x) || !fin(o.y) || !fin(o.width) || !fin(o.height)) ? null
                : {rings: [], params: {x: o.x, y: o.y, w: o.width, h: o.height, angle: fin(o.angle) ? o.angle : 0}},
        },
    }],
    [Shape.ELLIPSE, {
        id: "ellipse", base: "area", icon: "ph-circle", paramLayout: ["cx", "cy", "rx", "ry", "angle"],
        fit: rings => ellipseFromRing(rings[0]) as any,
        normalize(rec) {
            const p: any = rec.params;
            if (!p || !fin(p.cx) || !fin(p.cy) || !fin(p.rx) || !fin(p.ry)) return null;
            const e: EllipseParams = {cx: p.cx, cy: p.cy, rx: Math.abs(p.rx), ry: Math.abs(p.ry), angle: fin(p.angle) ? p.angle : 0};
            if (!(e.rx > 0) || !(e.ry > 0)) return null;
            return {rings: [ellipseRing(e)], params: [e.cx, e.cy, e.rx, e.ry, e.angle]};
        },
        handles(rec) {
            const e = rec.params as EllipseParams;
            const a = e.angle * DEG, c = Math.cos(a), s = Math.sin(a);
            return [
                {kind: "ellipse", ring: 0, index: 0, x: e.cx + e.rx * c, y: e.cy + e.rx * s},
                {kind: "ellipse", ring: 0, index: 1, x: e.cx - e.ry * s, y: e.cy + e.ry * c},
                {kind: "ellipse", ring: 0, index: 2, x: e.cx - e.rx * c, y: e.cy - e.rx * s},
                {kind: "ellipse", ring: 0, index: 3, x: e.cx + e.ry * s, y: e.cy - e.ry * c},
            ];
        },
        drag(rec, h, p) {
            const e = rec.params as EllipseParams;
            const a = e.angle * DEG, ux = Math.cos(a), uy = Math.sin(a);
            const dx = p.x - e.cx, dy = p.y - e.cy;
            const params: EllipseParams = {...e};
            if (h.index % 2 === 0) params.rx = Math.max(1e-3, Math.abs(dx * ux + dy * uy));
            else params.ry = Math.max(1e-3, Math.abs(-dx * uy + dy * ux));
            return {...rec, params, rings: [ellipseRing(params)]};
        },
        wire: {
            to: rec => {
                const p: any = rec.params || {};
                return {cx: p.cx, cy: p.cy, rx: p.rx, ry: p.ry, angle: p.angle || 0};
            },
            from: o => (!fin(o.cx) || !fin(o.cy) || !fin(o.rx) || !fin(o.ry)) ? null
                : {rings: [], params: {cx: o.cx, cy: o.cy, rx: o.rx, ry: o.ry, angle: fin(o.angle) ? o.angle : 0}},
        },
    }],
    [Shape.POINT, {id: "point", base: "marker", icon: "ph-dot-outline"}],
    [Shape.LINE, {id: "line", base: "path", icon: "ph-line-segment", insertable: false, normalize: normalizeEndpoints, wire: endpointsWire}],
    [Shape.ARROW, {
        id: "arrow", base: "path", icon: "ph-arrow-up-right", insertable: false, measured: false,
        normalize: normalizeEndpoints, segments: arrowHead, wire: endpointsWire,
    }],
    [Shape.ANGLE, {
        id: "angle", base: "path", icon: "ph-angle", insertable: false, minVertices: 3,
        normalize(rec) {
            const rings = normalizeRings(rec, {closed: false, multi: false, min: 3});
            return rings && (rings[0].length >> 1) === 3 ? {rings} : null;
        },
        segments: angleArc,
        metrics: rings => ({angleDeg: vertexAngle(rings[0])}),
    }],
    [Shape.TEXT, {
        id: "text", base: "text", icon: "ph-text-t", paramLayout: ["x", "y", "fontSize"],
        normalize(rec) {
            const p: any = rec.params;
            if (!p || !fin(p.x) || !fin(p.y) || typeof p.text !== "string") return null;
            const tp: TextParams = {x: p.x, y: p.y, fontSize: fin(p.fontSize) && p.fontSize > 0 ? p.fontSize : 40, text: p.text};
            return {rings: [textRing(tp)], params: [tp.x, tp.y, tp.fontSize]};
        },
        handles: () => [],
        wire: {
            to: rec => {
                const p: any = rec.params || {};
                return {x: p.x, y: p.y, fontSize: p.fontSize, text: String(p.text ?? "")};
            },
            from: o => (!fin(o.x) || !fin(o.y) || typeof o.text !== "string") ? null
                : {rings: [], params: {x: o.x, y: o.y, fontSize: fin(o.fontSize) ? o.fontSize : 40, text: o.text}},
        },
    }],
    [Shape.MULTIPOLYGON, {id: "multipolygon", base: "area", icon: "ph-polygon", multiRing: true}],
];

// ------------------------------------------------------------------ registry

export class KindRegistry {
    private readonly _byCode: (RegisteredKind | undefined)[] = [];
    private readonly _codes = new Map<string, number>();
    private readonly _listeners = new Set<(k: RegisteredKind) => void>();
    private _next = 11;

    constructor() {
        for (const [code, k] of BUILTIN) this._put(code, k, true);
    }

    private _put(code: number, k: ShapeKind, builtin: boolean): RegisteredKind {
        const reg: RegisteredKind = Object.freeze({...k, code, builtin});
        this._byCode[code] = reg;
        this._codes.set(k.id, code);
        return reg;
    }

    /**
     * Register a kind; returns its type code. Registering the same descriptor
     * id twice returns the existing code — a kind cannot be replaced or removed,
     * because live annotations reference its code.
     */
    register(kind: ShapeKind): number {
        if (!kind || typeof kind !== "object" || typeof kind.id !== "string" || !ID_RE.test(kind.id)) {
            throw new Error("annotations-gl: a kind needs an id matching [a-z0-9][a-z0-9_-]{0,63}");
        }
        const existing = this._codes.get(kind.id);
        if (existing !== undefined) return existing;
        if (kind.base !== "area" && kind.base !== "path" && kind.base !== "marker") {
            throw new Error(`annotations-gl: kind '${kind.id}' needs base 'area', 'path' or 'marker'`);
        }
        if (kind.paramLayout) {
            if (kind.paramLayout.length > MAX_PARAMS) throw new Error(`annotations-gl: kind '${kind.id}' has more than ${MAX_PARAMS} parameters`);
            if (kind.paramLayout.length && typeof kind.normalize !== "function") {
                throw new Error(`annotations-gl: kind '${kind.id}' has parameters, so it must implement normalize()`);
            }
        }
        if (this._next > 255) throw new Error("annotations-gl: no free kind codes");
        const reg = this._put(this._next++, kind, false);
        for (const fn of Array.from(this._listeners)) fn(reg);
        return reg.code;
    }

    get(code: number): RegisteredKind | undefined {
        return this._byCode[code];
    }

    byId(id: unknown): RegisteredKind | undefined {
        if (typeof id !== "string") return undefined;
        const code = this._codes.get(id.toLowerCase());
        return code === undefined ? undefined : this._byCode[code];
    }

    idOf(code: number): string {
        return this._byCode[code]?.id ?? "";
    }

    list(): RegisteredKind[] {
        return this._byCode.filter((k): k is RegisteredKind => !!k);
    }

    on(fn: (k: RegisteredKind) => void): () => void {
        this._listeners.add(fn);
        return () => this._listeners.delete(fn);
    }
}

/** One registry per page: type codes must mean the same thing in every viewer layer. */
export const KINDS = new KindRegistry();

export const isAreaCode = (t: number) => KINDS.get(t)?.base === "area";
export const isMarkerCode = (t: number) => KINDS.get(t)?.base === "marker";

/** Display title. `t` translates inside the module's own namespace. */
export function kindTitle(kind: RegisteredKind | undefined, t: (key: string) => string): string {
    if (!kind) return "";
    if (kind.titleKey) {
        const tr = (globalThis as any).$?.t;
        return typeof tr === "function" ? String(tr(kind.titleKey)) : kind.id;
    }
    return kind.builtin ? t(`shape.${kind.id}`) : kind.id;
}

/**
 * A kind this page does not know (a file written with an extension that is not
 * loaded). The annotation is kept as plain geometry and the original kind
 * travels along, so exporting it again loses nothing.
 */
export interface ForeignKind {
    kind: string;
    params?: Record<string, number | string>;
}

export function sanitizeForeign(v: unknown): ForeignKind | undefined {
    const o = v as any;
    if (!o || typeof o !== "object" || typeof o.kind !== "string" || !ID_RE.test(o.kind.toLowerCase())) return undefined;
    const out: ForeignKind = {kind: o.kind.toLowerCase()};
    if (o.params && typeof o.params === "object" && !Array.isArray(o.params)) {
        const params: Record<string, number | string> = {};
        let n = 0;
        for (const [k, val] of Object.entries(o.params)) {
            if (n >= 16 || k.length > 64) break;
            if (fin(val)) params[k] = val;
            else if (typeof val === "string") params[k] = val.slice(0, 256);
            else continue;
            n++;
        }
        if (n) out.params = params;
    }
    return out;
}

/** Built-in type to hold the plain geometry of an unknown kind. */
export function fallbackType(base: unknown, ringCount: number): number {
    if (base === "marker") return Shape.POINT;
    if (base === "path") return Shape.POLYLINE;
    return ringCount > 1 ? Shape.MULTIPOLYGON : Shape.POLYGON;
}
