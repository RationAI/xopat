/**
 * Fabric 5.2 geometry semantics, re-implemented without fabric.
 *
 * The native annotation format is the serialized fabric object model: `left`/`top`
 * are measured at the object's ORIGIN, the object's local space is centred, and
 * the dimensions fabric uses to place the centre include the stroke width. Reading
 * that format correctly therefore means reproducing fabric's
 * `calcTransformMatrix()` exactly; this file is that reproduction, and nothing
 * else depends on fabric.
 *
 * Reference: fabric 5.2.1 `fabric.Object#translateToGivenOrigin`,
 * `#_getTransformedDimensions`, `#calcOwnMatrix`, `fabric.util.calcDimensionsMatrix`,
 * `fabric.Line#calcLinePoints`, `fabric.Polyline#_setPositionDimensions`.
 */
import {boundsOfRings, ellipseRing, rectFromCorners, textRing} from "./geometry";
import type {EllipseParams, PointParams, RectParams, ShapeCode, TextParams} from "./types";
import {Shape} from "./types";

export type Mat = [number, number, number, number, number, number];

const IDENTITY: Mat = [1, 0, 0, 1, 0, 0];
const DEG = Math.PI / 180;

export function multiply(a: Mat, b: Mat): Mat {
    return [
        a[0] * b[0] + a[2] * b[1],
        a[1] * b[0] + a[3] * b[1],
        a[0] * b[2] + a[2] * b[3],
        a[1] * b[2] + a[3] * b[3],
        a[0] * b[4] + a[2] * b[5] + a[4],
        a[1] * b[4] + a[3] * b[5] + a[5],
    ];
}

export function apply(m: Mat, x: number, y: number): [number, number] {
    return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

export function invert(m: Mat): Mat | null {
    const det = m[0] * m[3] - m[1] * m[2];
    if (!det || !Number.isFinite(det)) return null;
    const r = 1 / det;
    return [
        m[3] * r, -m[1] * r, -m[2] * r, m[0] * r,
        (m[2] * m[5] - m[3] * m[4]) * r,
        (m[1] * m[4] - m[0] * m[5]) * r,
    ];
}

const num = (v: unknown, d: number): number => (typeof v === "number" && Number.isFinite(v) ? v : d);

function originOffset(v: unknown, axis: "x" | "y"): number {
    if (typeof v === "number" && Number.isFinite(v)) return v - 0.5;
    if (axis === "x") return v === "center" ? 0 : v === "right" ? 0.5 : -0.5;
    return v === "center" ? 0 : v === "bottom" ? 0.5 : -0.5;
}

/** The transform-relevant subset of a serialized fabric object. */
export interface FabricFrame {
    left: number; top: number;
    originX: unknown; originY: unknown;
    angle: number;
    scaleX: number; scaleY: number;
    flipX: boolean; flipY: boolean;
    skewX: number; skewY: number;
    strokeWidth: number;
    strokeUniform: boolean;
    /** Untransformed width/height as fabric computes them for this type. */
    width: number; height: number;
}

/**
 * Stroke width used when the record does not carry one. Fabric's own default is 1,
 * but a trimmed native record (the `annotations` module drops `strokeWidth` on
 * import) is a literal whose `left`/`top` already are the top-left corner — that
 * module's `toPointArray` treats such a record as having no matrix. 0 reproduces
 * that reading exactly.
 */
export const DEFAULT_STROKE_WIDTH = 0;

export function frameOf(o: any, width: number, height: number): FabricFrame {
    return {
        left: num(o.left, 0),
        top: num(o.top, 0),
        originX: o.originX ?? "left",
        originY: o.originY ?? "top",
        angle: num(o.angle, 0),
        scaleX: num(o.scaleX, 1),
        scaleY: num(o.scaleY, 1),
        flipX: o.flipX === true,
        flipY: o.flipY === true,
        skewX: num(o.skewX, 0),
        skewY: num(o.skewY, 0),
        strokeWidth: num(o.strokeWidth, DEFAULT_STROKE_WIDTH),
        strokeUniform: o.strokeUniform === true,
        width, height,
    };
}

function dimensionsMatrix(f: FabricFrame): Mat {
    let m: Mat = [f.scaleX * (f.flipX ? -1 : 1), 0, 0, f.scaleY * (f.flipY ? -1 : 1), 0, 0];
    if (f.skewX) m = multiply(m, [1, 0, Math.tan(f.skewX * DEG), 1, 0, 0]);
    if (f.skewY) m = multiply(m, [1, Math.tan(f.skewY * DEG), 0, 1, 0, 0]);
    return m;
}

/** fabric `_getTransformedDimensions()` */
export function transformedDimensions(f: FabricFrame): [number, number] {
    const dimX = f.strokeUniform ? f.width : f.width + f.strokeWidth;
    const dimY = f.strokeUniform ? f.height : f.height + f.strokeWidth;
    let w: number, h: number;
    if (f.skewX === 0 && f.skewY === 0) {
        w = dimX * f.scaleX;
        h = dimY * f.scaleY;
    } else {
        const m = dimensionsMatrix({...f, flipX: false, flipY: false});
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const [x, y] of [[-dimX / 2, -dimY / 2], [dimX / 2, -dimY / 2], [-dimX / 2, dimY / 2], [dimX / 2, dimY / 2]]) {
            const [px, py] = apply(m, x, y);
            minX = Math.min(minX, px); maxX = Math.max(maxX, px);
            minY = Math.min(minY, py); maxY = Math.max(maxY, py);
        }
        w = maxX - minX;
        h = maxY - minY;
    }
    return f.strokeUniform ? [w + f.strokeWidth, h + f.strokeWidth] : [w, h];
}

/** fabric `getCenterPoint()` */
export function centerPoint(f: FabricFrame): [number, number] {
    const ox = 0 - originOffset(f.originX, "x");
    const oy = 0 - originOffset(f.originY, "y");
    let x = f.left, y = f.top;
    if (ox || oy) {
        const [dw, dh] = transformedDimensions(f);
        x += ox * dw;
        y += oy * dh;
    }
    if (f.angle) {
        const a = f.angle * DEG, c = Math.cos(a), s = Math.sin(a);
        const dx = x - f.left, dy = y - f.top;
        x = f.left + dx * c - dy * s;
        y = f.top + dx * s + dy * c;
    }
    return [x, y];
}

/** fabric `calcOwnMatrix()` — local (centred) space to parent space. */
export function ownMatrix(f: FabricFrame): Mat {
    const [cx, cy] = centerPoint(f);
    const a = f.angle * DEG;
    const rot: Mat = [Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), 0, 0];
    return multiply(multiply([1, 0, 0, 1, cx, cy], rot), dimensionsMatrix(f));
}

// ------------------------------------------------------------------ decoding

export interface DecodedGeometry {
    type: ShapeCode;
    rings: number[][];
    params?: RectParams | EllipseParams | PointParams | TextParams;
}

type Pt = {x: number; y: number};

function readPoints(v: unknown): Pt[] | null {
    if (!Array.isArray(v)) return null;
    const out: Pt[] = [];
    for (const p of v) {
        if (!p || typeof p !== "object") return null;
        const x = (p as any).x, y = (p as any).y;
        if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) return null;
        out.push({x, y});
    }
    return out;
}

function bboxOfPts(rings: Pt[][]): {minX: number; minY: number; w: number; h: number} {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const r of rings) for (const p of r) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
    }
    return {minX, minY, w: maxX - minX, h: maxY - minY};
}

/** Points-based shapes: absolute = M · (p − pathOffset). */
function pointsRings(o: any, rings: Pt[][], parent: Mat): number[][] {
    const bb = bboxOfPts(rings);
    const f = frameOf(o, bb.w, bb.h);
    // fabric `_setPositionDimensions`: a missing left/top is derived from the
    // points (their top-left minus half a stroke), expressed at the origin.
    if (typeof o.left !== "number" || typeof o.top !== "number") {
        const [dw, dh] = transformedDimensions(f);
        if (typeof o.left !== "number") f.left = bb.minX - f.strokeWidth / 2 + (originOffset(f.originX, "x") + 0.5) * dw;
        if (typeof o.top !== "number") f.top = bb.minY - f.strokeWidth / 2 + (originOffset(f.originY, "y") + 0.5) * dh;
    }
    const m = multiply(parent, ownMatrix(f));
    const pox = bb.minX + bb.w / 2, poy = bb.minY + bb.h / 2;
    return rings.map(r => {
        const out: number[] = [];
        for (const p of r) {
            const [x, y] = apply(m, p.x - pox, p.y - poy);
            out.push(x, y);
        }
        return out;
    });
}

function lineEndpoints(o: any, parent: Mat): number[] | null {
    const x1 = num(o.x1, NaN), y1 = num(o.y1, NaN), x2 = num(o.x2, NaN), y2 = num(o.y2, NaN);
    if (![x1, y1, x2, y2].every(Number.isFinite)) return null;
    const w = Math.abs(x2 - x1), h = Math.abs(y2 - y1);
    // fabric fills a missing frame from the endpoints (`_getLeftToOriginX`)
    const frameSrc = {...o};
    if (typeof o.left !== "number") frameSrc.left = Math.min(x1, x2);
    if (typeof o.top !== "number") frameSrc.top = Math.min(y1, y2);
    const m = multiply(parent, ownMatrix(frameOf(frameSrc, w, h)));
    const xm = x1 <= x2 ? -1 : 1, ym = y1 <= y2 ? -1 : 1;
    const a = apply(m, xm * w * 0.5, ym * h * 0.5);
    const b = apply(m, xm * w * -0.5, ym * h * -0.5);
    return [a[0], a[1], b[0], b[1]];
}

function ellipseParams(o: any, parent: Mat, rxRaw: number, ryRaw: number): EllipseParams {
    const m = multiply(parent, ownMatrix(frameOf(o, rxRaw * 2, ryRaw * 2)));
    const [cx, cy] = apply(m, 0, 0);
    const [ax, ay] = apply(m, rxRaw, 0);
    const [bx, by] = apply(m, 0, ryRaw);
    const rx = Math.hypot(ax - cx, ay - cy), ry = Math.hypot(bx - cx, by - cy);
    const angle = Math.atan2(ay - cy, ax - cx) / DEG;
    return {cx, cy, rx, ry, angle: Math.abs(angle) < 1e-9 ? 0 : angle};
}

function rectParams(o: any, parent: Mat): RectParams | null {
    const w = num(o.width, NaN), h = num(o.height, NaN);
    if (!(w >= 0) || !(h >= 0)) return null;
    const m = multiply(parent, ownMatrix(frameOf(o, w, h)));
    const corners: number[] = [];
    for (const [x, y] of [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]]) {
        const p = apply(m, x, y);
        corners.push(p[0], p[1]);
    }
    return rectFromCorners(corners);
}

function textParams(o: any, parent: Mat): TextParams | null {
    const text = typeof o.text === "string" ? o.text : null;
    if (text === null) return null;
    const fontSize = num(o.fontSize, 40);
    const w = num(o.width, NaN), h = num(o.height, NaN);
    let x: number, y: number;
    if (Number.isFinite(w) && Number.isFinite(h)) {
        const m = multiply(parent, ownMatrix(frameOf(o, w, h)));
        [x, y] = apply(m, -w / 2, -h / 2);
    } else {
        [x, y] = apply(parent, num(o.left, 0), num(o.top, 0));
    }
    const scale = Math.abs(num(o.scaleY, 1));
    return {x, y, fontSize: fontSize * scale, text};
}

function shapeOf(o: any): ShapeCode | null {
    const fid = typeof o.factoryID === "string" ? o.factoryID : "";
    switch (fid) {
        case "polygon": return Shape.POLYGON;
        case "polyline": return Shape.POLYLINE;
        case "rect": return Shape.RECT;
        case "ellipse": return Shape.ELLIPSE;
        case "point": return Shape.POINT;
        case "line": return Shape.LINE;
        case "arrow": return Shape.ARROW;
        case "angle": return Shape.ANGLE;
        case "text": return Shape.TEXT;
        case "multipolygon": return Shape.MULTIPOLYGON;
    }
    switch (o.type) {
        case "polygon": return Shape.POLYGON;
        case "polyline": return Shape.POLYLINE;
        case "rect": return Shape.RECT;
        case "ellipse": case "circle": return Shape.ELLIPSE;
        case "line": return Shape.LINE;
        case "i-text": case "text": case "textbox": return Shape.TEXT;
        case "path": return Array.isArray(o.points) ? Shape.MULTIPOLYGON : null;
        // A group is an arrow only when nothing says otherwise: the fabric `group`
        // factory (arbitrary children) has no counterpart here and is skipped.
        case "group": return fid === "" ? Shape.ARROW : null;
    }
    return null;
}

/**
 * Geometry of one serialized fabric annotation in absolute image coordinates,
 * or null when the record is malformed (the caller counts and skips it).
 *
 * @param parent transform of an enclosing group (identity for top-level objects)
 */
/**
 * The pre-3.0 `ruler`: a Group[line, text] whose children sit relative to the
 * group's centre. The fabric module migrates it to a `line` on import
 * (`_migrateRetiredFactory`); this is the same endpoint math, so a stored ruler
 * comes back exactly where fabric put it. A ruler without a line child has no
 * geometry and is skipped, as there.
 */
function legacyRulerGeometry(o: any, parent: Mat): DecodedGeometry | null {
    const line = Array.isArray(o.objects) ? o.objects.find((c: any) => c?.type === "line") : undefined;
    if (!line) return null;
    const cx = num(o.left, 0) + num(o.width, 0) / 2;
    const cy = num(o.top, 0) + num(o.height, 0) / 2;
    const [x1, y1] = apply(parent, num(line.x1, NaN) + cx, num(line.y1, NaN) + cy);
    const [x2, y2] = apply(parent, num(line.x2, NaN) + cx, num(line.y2, NaN) + cy);
    if (![x1, y1, x2, y2].every(Number.isFinite)) return null;
    return {type: Shape.LINE, rings: [[x1, y1, x2, y2]]};
}

export function decodeFabricGeometry(o: any, parent: Mat = IDENTITY): DecodedGeometry | null {
    if (!o || typeof o !== "object") return null;
    if (o.factoryID === "ruler") return legacyRulerGeometry(o, parent);
    const type = shapeOf(o);
    if (type === null) return null;

    switch (type) {
        case Shape.POLYGON:
        case Shape.POLYLINE:
        case Shape.ANGLE: {
            const pts = readPoints(o.points);
            if (!pts || pts.length < (type === Shape.POLYGON ? 3 : 2)) return null;
            return {type, rings: pointsRings(o, [pts], parent)};
        }
        case Shape.MULTIPOLYGON: {
            if (!Array.isArray(o.points)) return null;
            const rings: Pt[][] = [];
            for (const r of o.points) {
                const pts = readPoints(r);
                if (!pts) return null;
                if (pts.length >= 3) rings.push(pts);
            }
            if (!rings.length) return null;
            return {type, rings: pointsRings(o, rings, parent)};
        }
        case Shape.RECT: {
            const p = rectParams(o, parent);
            if (!p || !(p.w > 0) || !(p.h > 0)) return null;
            return {type, rings: [rectCornersOf(p)], params: p};
        }
        case Shape.ELLIPSE: {
            const rx = o.type === "circle" ? num(o.radius, NaN) : num(o.rx, NaN);
            const ry = o.type === "circle" ? rx : num(o.ry, NaN);
            if (!(rx > 0) || !(ry > 0)) return null;
            const p = ellipseParams(o, parent, rx, ry);
            return {type, rings: [ellipseRing(p)], params: p};
        }
        case Shape.POINT: {
            // The point factory is centre-origin and its `toPointArray` reads
            // `left/top` literally; the trimmed record has no `originX` to say so.
            const [x, y] = apply(parent, num(o.left, NaN), num(o.top, NaN));
            if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
            return {type, rings: [[x, y]], params: {x, y}};
        }
        case Shape.LINE: {
            const e = lineEndpoints(o, parent);
            return e ? {type, rings: [e]} : null;
        }
        case Shape.TEXT: {
            const p = textParams(o, parent);
            return p ? {type, rings: [textRing(p)], params: p} : null;
        }
        case Shape.ARROW: {
            if (o.type !== "group" || !Array.isArray(o.objects)) {
                // A bare line carrying the arrow factory id.
                const e = lineEndpoints(o, parent);
                return e ? {type, rings: [e]} : null;
            }
            const bw = num(o.width, 0), bh = num(o.height, 0);
            const gm = multiply(parent, ownMatrix(frameOf(o, bw, bh)));
            const line = o.objects.find((c: any) => c && c.type === "line");
            if (!line) return null;
            const e = lineEndpoints(line, gm);
            if (!e) return null;
            const head = o.objects.find((c: any) => c && c.type === "triangle");
            if (head) {
                const tf = frameOf(head, num(head.width, 0), num(head.height, 0));
                const [hx, hy] = apply(multiply(gm, ownMatrix(tf)), 0, 0);
                const d0 = (hx - e[0]) ** 2 + (hy - e[1]) ** 2;
                const d1 = (hx - e[2]) ** 2 + (hy - e[3]) ** 2;
                // Ring order is tail → head.
                if (d0 < d1) return {type, rings: [[e[2], e[3], e[0], e[1]]]};
            }
            return {type, rings: [e]};
        }
    }
    return null;
}

function rectCornersOf(p: RectParams): number[] {
    const c = Math.cos(p.angle * DEG), s = Math.sin(p.angle * DEG);
    return [
        p.x, p.y,
        p.x + p.w * c, p.y + p.w * s,
        p.x + p.w * c - p.h * s, p.y + p.w * s + p.h * c,
        p.x - p.h * s, p.y + p.h * c,
    ];
}

// ------------------------------------------------------------------ encoding

const round = (v: number) => Math.round(v * 100) / 100;

function ptsOf(r: ArrayLike<number>): Pt[] {
    const out: Pt[] = [];
    for (let i = 0; i + 1 < r.length; i += 2) out.push({x: round(r[i]), y: round(r[i + 1])});
    return out;
}

/** Identity frame: origin top-left, no stroke, so `left/top` are the literal corner. */
function identityFrame(left: number, top: number, width: number, height: number) {
    return {
        left: round(left), top: round(top), width: round(width), height: round(height),
        originX: "left", originY: "top", angle: 0, scaleX: 1, scaleY: 1, strokeWidth: 0,
    };
}

/**
 * Serialized fabric geometry for a shape. Written so fabric's matrix maps it back
 * onto the same absolute coordinates (strokeWidth 0, origin top-left), and so the
 * `annotations` module's trimmed import (`exportsGeometry` props only) reads the
 * same outline.
 */
export function encodeFabricGeometry(type: ShapeCode, rings: ArrayLike<number>[], params?: any): Record<string, unknown> {
    switch (type) {
        case Shape.POLYGON:
        case Shape.POLYLINE:
        case Shape.ANGLE: {
            const b = boundsOfRings([rings[0]]);
            return {
                type: type === Shape.POLYGON ? "polygon" : "polyline",
                ...identityFrame(b.minX, b.minY, b.maxX - b.minX, b.maxY - b.minY),
                points: ptsOf(rings[0]),
            };
        }
        case Shape.MULTIPOLYGON: {
            const b = boundsOfRings(rings);
            return {
                type: "path",
                fillRule: "evenodd",
                ...identityFrame(b.minX, b.minY, b.maxX - b.minX, b.maxY - b.minY),
                points: rings.map(ptsOf),
            };
        }
        case Shape.RECT: {
            const p = params as RectParams;
            return {
                type: "rect",
                ...identityFrame(p.x, p.y, p.w, p.h),
                angle: p.angle ? round(p.angle * 1e4) / 1e4 : 0,
            };
        }
        case Shape.ELLIPSE: {
            const p = params as EllipseParams;
            // (left, top) such that rotating (left+rx, top+ry) about it by `angle`
            // lands on the centre — fabric rotates about the origin corner.
            const a = (p.angle || 0) * DEG, c = Math.cos(a), s = Math.sin(a);
            const left = p.cx - (p.rx * c - p.ry * s);
            const top = p.cy - (p.rx * s + p.ry * c);
            return {
                type: "ellipse",
                ...identityFrame(left, top, p.rx * 2, p.ry * 2),
                rx: round(p.rx), ry: round(p.ry),
                angle: p.angle ? round(p.angle * 1e4) / 1e4 : 0,
            };
        }
        case Shape.POINT: {
            const p = params as PointParams;
            return {
                type: "ellipse",
                left: round(p.x), top: round(p.y), rx: 0, ry: 0, width: 0, height: 0,
                originX: "center", originY: "center", angle: 0, scaleX: 1, scaleY: 1, strokeWidth: 0,
            };
        }
        case Shape.LINE: {
            const r = rings[0];
            const x1 = round(r[0]), y1 = round(r[1]), x2 = round(r[2]), y2 = round(r[3]);
            return {
                type: "line",
                ...identityFrame(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1)),
                x1, y1, x2, y2,
            };
        }
        case Shape.TEXT: {
            const p = params as TextParams;
            return {
                type: "i-text",
                left: round(p.x), top: round(p.y), originX: "left", originY: "top",
                angle: 0, scaleX: 1, scaleY: 1, strokeWidth: 0,
                text: p.text, fontSize: round(p.fontSize),
            };
        }
        case Shape.ARROW: {
            const r = rings[0];
            const tx = r[0], ty = r[1], hx = r[2], hy = r[3];
            const minX = Math.min(tx, hx), minY = Math.min(ty, hy);
            const w = Math.abs(hx - tx), h = Math.abs(hy - ty);
            const gcx = minX + w / 2, gcy = minY + h / 2;
            const len = Math.hypot(hx - tx, hy - ty);
            const head = Math.max(1, len * 0.15);
            const lx1 = round(tx - gcx), ly1 = round(ty - gcy), lx2 = round(hx - gcx), ly2 = round(hy - gcy);
            return {
                type: "group",
                ...identityFrame(minX, minY, w, h),
                objects: [
                    {
                        type: "line",
                        ...identityFrame(Math.min(lx1, lx2), Math.min(ly1, ly2), Math.abs(lx2 - lx1), Math.abs(ly2 - ly1)),
                        x1: lx1, y1: ly1, x2: lx2, y2: ly2,
                    },
                    {
                        type: "triangle",
                        left: round(hx - gcx), top: round(hy - gcy),
                        originX: "center", originY: "center",
                        width: round(head), height: round(head),
                        angle: round(Math.atan2(hy - ty, hx - tx) / DEG + 90),
                        scaleX: 1, scaleY: 1, strokeWidth: 0,
                    },
                ],
            };
        }
    }
    return {};
}
