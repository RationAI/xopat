/**
 * Pure geometry helpers over flat rings (`[x0,y0,x1,y1,…]`). No DOM, no globals —
 * unit-testable in Node.
 */
import type {Bounds, EllipseParams, RectParams, TextParams} from "./types";

export type Ring = ArrayLike<number>;

const DEG = Math.PI / 180;

/** Rect corners. Fabric rotates a rect about its origin, the top-left corner. */
export function rectRing(p: RectParams): number[] {
    const c = Math.cos((p.angle || 0) * DEG), s = Math.sin((p.angle || 0) * DEG);
    const pts: number[] = [];
    for (const [dx, dy] of [[0, 0], [p.w, 0], [p.w, p.h], [0, p.h]]) {
        pts.push(p.x + dx * c - dy * s, p.y + dx * s + dy * c);
    }
    return pts;
}

/** Rect params recovered from four corners (inverse of {@link rectRing}). */
export function rectFromCorners(r: Ring): RectParams {
    const x0 = r[0], y0 = r[1];
    const ux = r[2] - x0, uy = r[3] - y0;
    const vx = r[6] - x0, vy = r[7] - y0;
    const w = Math.hypot(ux, uy), h = Math.hypot(vx, vy);
    const angle = w > 0 ? Math.atan2(uy, ux) / DEG : 0;
    return {x: x0, y: y0, w, h, angle: Math.abs(angle) < 1e-9 ? 0 : angle};
}

/** Number of segments that keeps the polygonal ellipse within ~0.25 px of the curve. */
export function ellipseSegments(rx: number, ry: number): number {
    const r = Math.max(Math.abs(rx), Math.abs(ry), 1e-6);
    // chord sagitta r(1-cos(π/n)) <= 0.25  =>  n >= π / acos(1 - 0.25/r)
    const n = r <= 0.25 ? 8 : Math.PI / Math.acos(Math.max(-1, 1 - 0.25 / r));
    return Math.max(16, Math.min(256, Math.ceil(n)));
}

export function ellipseRing(p: EllipseParams, segments = ellipseSegments(p.rx, p.ry)): number[] {
    const c = Math.cos((p.angle || 0) * DEG), s = Math.sin((p.angle || 0) * DEG);
    const pts: number[] = new Array(segments * 2);
    for (let i = 0; i < segments; i++) {
        const t = (i / segments) * Math.PI * 2;
        const lx = p.rx * Math.cos(t), ly = p.ry * Math.sin(t);
        pts[i * 2] = p.cx + lx * c - ly * s;
        pts[i * 2 + 1] = p.cy + lx * s + ly * c;
    }
    return pts;
}

/** Approximate text box (no font metrics available off-screen). */
export function textRing(p: TextParams): number[] {
    const lines = String(p.text ?? "").split("\n");
    const longest = lines.reduce((m, l) => Math.max(m, l.length), 1);
    const w = Math.max(1, longest) * p.fontSize * 0.6;
    const h = lines.length * p.fontSize * 1.16;
    return [p.x, p.y, p.x + w, p.y, p.x + w, p.y + h, p.x, p.y + h];
}

export function emptyBounds(): Bounds {
    return {minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity};
}

export function extendBounds(b: Bounds, ring: Ring): Bounds {
    for (let i = 0; i + 1 < ring.length; i += 2) {
        const x = ring[i], y = ring[i + 1];
        if (x < b.minX) b.minX = x;
        if (y < b.minY) b.minY = y;
        if (x > b.maxX) b.maxX = x;
        if (y > b.maxY) b.maxY = y;
    }
    return b;
}

export function boundsOfRings(rings: Ring[]): Bounds {
    const b = emptyBounds();
    for (const r of rings) extendBounds(b, r);
    return b;
}

/** Signed shoelace area (positive = clockwise in y-down image space). */
export function signedArea(r: Ring): number {
    const n = r.length >> 1;
    let a = 0;
    for (let i = 0, j = n - 1; i < n; j = i++) {
        a += (r[j * 2] * r[i * 2 + 1]) - (r[i * 2] * r[j * 2 + 1]);
    }
    return a / 2;
}

export function pointInRing(x: number, y: number, r: Ring): boolean {
    const n = r.length >> 1;
    let inside = false;
    for (let i = 0, j = n - 1; i < n; j = i++) {
        const xi = r[i * 2], yi = r[i * 2 + 1], xj = r[j * 2], yj = r[j * 2 + 1];
        if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) inside = !inside;
    }
    return inside;
}

/** Does the segment a→b touch the axis-aligned box (slab clipping). */
export function segmentTouchesBox(ax: number, ay: number, bx: number, by: number,
                                  minX: number, minY: number, maxX: number, maxY: number): boolean {
    let t0 = 0, t1 = 1;
    const dx = bx - ax, dy = by - ay;
    const clip = (p: number, q: number): boolean => {
        if (p === 0) return q >= 0;
        const r = q / p;
        if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; }
        else { if (r < t0) return false; if (r < t1) t1 = r; }
        return true;
    };
    return clip(-dx, ax - minX) && clip(dx, maxX - ax) && clip(-dy, ay - minY) && clip(dy, maxY - ay);
}

/**
 * Is the whole axis-aligned box inside the closed ring: one corner inside and no
 * ring edge touching the box. Exact for any simple ring, concave included.
 */
export function boxInsideRing(r: Ring, minX: number, minY: number, maxX: number, maxY: number): boolean {
    const n = r.length >> 1;
    if (n < 3 || !pointInRing(minX, minY, r)) return false;
    for (let i = 0, j = n - 1; i < n; j = i++) {
        if (segmentTouchesBox(r[j * 2], r[j * 2 + 1], r[i * 2], r[i * 2 + 1], minX, minY, maxX, maxY)) return false;
    }
    return true;
}

/** Even-odd containment over all rings (matches the fabric `evenodd` fill rule). */
export function pointInRingsEvenOdd(x: number, y: number, rings: Ring[]): boolean {
    let inside = false;
    for (const r of rings) if (pointInRing(x, y, r)) inside = !inside;
    return inside;
}

/**
 * Nesting depth of every ring: how many other rings contain it. Even depth =
 * outer boundary, odd = hole — the even-odd rule expressed per ring.
 */
export function ringDepths(rings: Ring[]): number[] {
    const depths = new Array(rings.length).fill(0);
    if (rings.length < 2) return depths;
    for (let i = 0; i < rings.length; i++) {
        const r = rings[i];
        if (r.length < 2) continue;
        // The middle of the first edge, not a vertex: rings that only touch at a vertex do not contain each other.
        const x = r.length >= 4 ? (r[0] + r[2]) / 2 : r[0], y = r.length >= 4 ? (r[1] + r[3]) / 2 : r[1];
        for (let j = 0; j < rings.length; j++) {
            if (i !== j && rings[j].length >= 6 && pointInRing(x, y, rings[j])) depths[i]++;
        }
    }
    return depths;
}

/**
 * Group even-odd rings into polygons with holes: each even-depth ring becomes an
 * outline, each odd-depth ring is attached to the smallest even ring enclosing it.
 */
export function groupEvenOdd(rings: Ring[]): {outer: number; holes: number[]}[] {
    const depths = ringDepths(rings);
    const groups: {outer: number; holes: number[]}[] = [];
    const groupOf = new Map<number, number>();
    for (let i = 0; i < rings.length; i++) {
        if (depths[i] % 2 === 0) {
            groupOf.set(i, groups.length);
            groups.push({outer: i, holes: []});
        }
    }
    for (let i = 0; i < rings.length; i++) {
        if (depths[i] % 2 === 0) continue;
        const r = rings[i];
        const x = (r[0] + r[2]) / 2, y = (r[1] + r[3]) / 2;
        let best = -1, bestArea = Infinity;
        for (let j = 0; j < rings.length; j++) {
            if (depths[j] !== depths[i] - 1 || !pointInRing(x, y, rings[j])) continue;
            const a = Math.abs(signedArea(rings[j]));
            if (a < bestArea) { bestArea = a; best = j; }
        }
        if (best >= 0) groups[groupOf.get(best)!].holes.push(i);
    }
    return groups;
}

/** Area under the even-odd rule. */
export function areaEvenOdd(rings: Ring[]): number {
    if (rings.length === 1) return Math.abs(signedArea(rings[0]));
    const depths = ringDepths(rings);
    let a = 0;
    for (let i = 0; i < rings.length; i++) {
        const ai = Math.abs(signedArea(rings[i]));
        a += depths[i] % 2 === 0 ? ai : -ai;
    }
    return Math.max(0, a);
}

export function ringLength(r: Ring, closed: boolean): number {
    const n = r.length >> 1;
    let len = 0;
    for (let i = 1; i < n; i++) len += Math.hypot(r[i * 2] - r[i * 2 - 2], r[i * 2 + 1] - r[i * 2 - 1]);
    if (closed && n > 2) len += Math.hypot(r[0] - r[n * 2 - 2], r[1] - r[n * 2 - 1]);
    return len;
}

export function distToSegmentSq(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
    const dx = bx - ax, dy = by - ay;
    const l2 = dx * dx + dy * dy;
    let t = l2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const qx = ax + t * dx - px, qy = ay + t * dy - py;
    return qx * qx + qy * qy;
}

/** Squared distance from a point to a ring's outline. */
export function distToRingSq(px: number, py: number, r: Ring, closed: boolean): number {
    const n = r.length >> 1;
    if (n === 0) return Infinity;
    if (n === 1) return (px - r[0]) ** 2 + (py - r[1]) ** 2;
    let best = Infinity;
    for (let i = 1; i < n; i++) {
        const d = distToSegmentSq(px, py, r[i * 2 - 2], r[i * 2 - 1], r[i * 2], r[i * 2 + 1]);
        if (d < best) best = d;
    }
    if (closed && n > 2) {
        const d = distToSegmentSq(px, py, r[n * 2 - 2], r[n * 2 - 1], r[0], r[1]);
        if (d < best) best = d;
    }
    return best;
}

/** Douglas–Peucker on a flat ring. Keeps first and last point. */
export function simplify(r: Ring, tolerance: number): number[] {
    const n = r.length >> 1;
    if (n <= 2 || tolerance <= 0) return Array.from(r);
    const keep = new Uint8Array(n);
    keep[0] = keep[n - 1] = 1;
    const tol2 = tolerance * tolerance;
    const stack: number[] = [0, n - 1];
    while (stack.length) {
        const last = stack.pop()!, first = stack.pop()!;
        let maxD = -1, idx = -1;
        for (let i = first + 1; i < last; i++) {
            const d = distToSegmentSq(r[i * 2], r[i * 2 + 1], r[first * 2], r[first * 2 + 1], r[last * 2], r[last * 2 + 1]);
            if (d > maxD) { maxD = d; idx = i; }
        }
        if (idx >= 0 && maxD > tol2) {
            keep[idx] = 1;
            stack.push(first, idx, idx, last);
        }
    }
    const out: number[] = [];
    for (let i = 0; i < n; i++) if (keep[i]) out.push(r[i * 2], r[i * 2 + 1]);
    return out;
}

/** Drop consecutive duplicate vertices and a closing vertex equal to the first. */
export function dedupeRing(r: Ring, closed: boolean): number[] {
    const out: number[] = [];
    for (let i = 0; i + 1 < r.length; i += 2) {
        const x = r[i], y = r[i + 1];
        const m = out.length;
        if (m >= 2 && out[m - 2] === x && out[m - 1] === y) continue;
        out.push(x, y);
    }
    if (closed && out.length >= 4 && out[0] === out[out.length - 2] && out[1] === out[out.length - 1]) {
        out.length -= 2;
    }
    return out;
}

export function translateRing(r: Ring, dx: number, dy: number): number[] {
    const out = new Array(r.length);
    for (let i = 0; i + 1 < r.length; i += 2) {
        out[i] = r[i] + dx;
        out[i + 1] = r[i + 1] + dy;
    }
    return out;
}

/** Angle (degrees, 0..180) at the middle vertex of a three-point ring. */
export function vertexAngle(r: Ring): number {
    if (r.length < 6) return 0;
    const ax = r[0] - r[2], ay = r[1] - r[3], bx = r[4] - r[2], by = r[5] - r[3];
    const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
    if (!la || !lb) return 0;
    const cos = Math.max(-1, Math.min(1, (ax * bx + ay * by) / (la * lb)));
    return Math.acos(cos) / DEG;
}

export function isFiniteRing(r: unknown): r is number[] {
    if (!Array.isArray(r) || r.length % 2 !== 0) return false;
    for (const v of r) if (typeof v !== "number" || !Number.isFinite(v)) return false;
    return true;
}
