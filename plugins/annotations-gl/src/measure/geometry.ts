/**
 * Geometry between annotations: ratios of areas, what lies inside what, and
 * how far apart things are. Works on outlines (flat `[x0, y0, x1, y1, …]`
 * rings, image pixels) and areas the engine already knows.
 *
 * Pure: no DOM, no globals — unit-testable in Node.
 */

/** What a comparison needs of an annotation. */
export interface Outline {
    id: number;
    presetId: string;
    /** Outer ring first. */
    rings: number[][];
    /** Area in image px² (NaN for an open shape). */
    areaPx: number;
}

export function centroid(ring: ArrayLike<number>): {x: number; y: number} {
    const n = ring.length >> 1;
    let x = 0, y = 0, a = 0;
    for (let i = 0, j = n - 1; i < n; j = i++) {
        const cross = ring[j * 2] * ring[i * 2 + 1] - ring[i * 2] * ring[j * 2 + 1];
        a += cross;
        x += (ring[j * 2] + ring[i * 2]) * cross;
        y += (ring[j * 2 + 1] + ring[i * 2 + 1]) * cross;
    }
    a *= 0.5;
    if (Math.abs(a) < 1e-9) {
        // A line or a point: the mean of its vertices.
        let mx = 0, my = 0;
        for (let i = 0; i < n; i++) { mx += ring[i * 2]; my += ring[i * 2 + 1]; }
        return {x: mx / Math.max(1, n), y: my / Math.max(1, n)};
    }
    return {x: x / (6 * a), y: y / (6 * a)};
}

export function pointInRing(px: number, py: number, ring: ArrayLike<number>): boolean {
    const n = ring.length >> 1;
    let inside = false;
    for (let i = 0, j = n - 1; i < n; j = i++) {
        const xi = ring[i * 2], yi = ring[i * 2 + 1], xj = ring[j * 2], yj = ring[j * 2 + 1];
        if (((yi > py) !== (yj > py)) && (px < ((xj - xi) * (py - yi)) / (yj - yi) + xi)) inside = !inside;
    }
    return inside;
}

function pointToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** Call `fn` with each segment of an outline; an open one has no closing segment. */
function eachSegment(ring: ArrayLike<number>, closed: boolean, fn: (ax: number, ay: number, bx: number, by: number) => boolean | void): boolean {
    const n = ring.length >> 1;
    if (n === 1) return fn(ring[0], ring[1], ring[0], ring[1]) === true;
    for (let i = closed && n > 2 ? 0 : 1; i < n; i++) {
        const j = i === 0 ? n - 1 : i - 1;
        if (fn(ring[j * 2], ring[j * 2 + 1], ring[i * 2], ring[i * 2 + 1]) === true) return true;
    }
    return false;
}

/** Smallest distance from a vertex of `a` to the outline of `b`. */
function vertexToRing(a: ArrayLike<number>, b: ArrayLike<number>, closedB: boolean): number {
    let min = Infinity;
    for (let k = 0; k + 1 < a.length; k += 2) {
        eachSegment(b, closedB, (ax, ay, bx, by) => {
            const d = pointToSegment(a[k], a[k + 1], ax, ay, bx, by);
            if (d < min) min = d;
        });
    }
    return min;
}

const orient = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number) => Math.sign((bx - ax) * (cy - ay) - (by - ay) * (cx - ax));
const within = (ax: number, ay: number, bx: number, by: number, px: number, py: number) =>
    Math.min(ax, bx) <= px && px <= Math.max(ax, bx) && Math.min(ay, by) <= py && py <= Math.max(ay, by);

/** Do segments a–b and c–d share a point (crossing, touching or overlapping)? */
export function segmentsIntersect(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number): boolean {
    const o1 = orient(ax, ay, bx, by, cx, cy), o2 = orient(ax, ay, bx, by, dx, dy);
    const o3 = orient(cx, cy, dx, dy, ax, ay), o4 = orient(cx, cy, dx, dy, bx, by);
    if (o1 !== o2 && o3 !== o4) return true;
    return (o1 === 0 && within(ax, ay, bx, by, cx, cy)) || (o2 === 0 && within(ax, ay, bx, by, dx, dy))
        || (o3 === 0 && within(cx, cy, dx, dy, ax, ay)) || (o4 === 0 && within(cx, cy, dx, dy, bx, by));
}

/**
 * Distance between two outlines: 0 when they cross or touch, else the smallest
 * vertex-to-edge distance either way. One lying wholly inside the other keeps
 * its distance to the boundary — that is a margin. Vertex-to-edge alone gave
 * two crossing squares several pixels of clearance.
 */
export function ringDistance(a: ArrayLike<number>, b: ArrayLike<number>, closedA = true, closedB = true): number {
    const crossing = eachSegment(a, closedA, (ax, ay, bx, by) =>
        eachSegment(b, closedB, (cx, cy, dx, dy) => segmentsIntersect(ax, ay, bx, by, cx, cy, dx, dy)));
    return crossing ? 0 : Math.min(vertexToRing(a, b, closedB), vertexToRing(b, a, closedA));
}

/** An outline that encloses an area; a path (NaN or zero area) has no closing edge. */
const isClosed = (o: Outline) => o.areaPx > 0;

/** How far a candidate is from a subject: 0 when the subject's centre lies inside it. Null without usable outlines. */
export function proximity(subject: Outline, candidate: Outline): number | null {
    const s = subject.rings[0], c = candidate.rings[0];
    if (!s?.length || !c?.length) return null;
    const centre = centroid(s);
    if (c.length >= 6 && pointInRing(centre.x, centre.y, c)) return 0;
    return ringDistance(s, c, isClosed(subject), isClosed(candidate));
}

/** Candidates nearest first; ties keep their order. */
export function rankByProximity(subject: Outline, candidates: Outline[]): {outline: Outline; distancePx: number}[] {
    const ranked: {outline: Outline; distancePx: number; i: number}[] = [];
    candidates.forEach((outline, i) => {
        const d = proximity(subject, outline);
        if (d !== null && Number.isFinite(d)) ranked.push({outline, distancePx: d, i});
    });
    return ranked.sort((a, b) => a.distancePx - b.distancePx || a.i - b.i).map(({outline, distancePx}) => ({outline, distancePx}));
}

export function summedArea(outlines: Outline[]): number {
    let total = 0;
    for (const o of outlines) if (Number.isFinite(o.areaPx)) total += o.areaPx;
    return total;
}

export interface AreaRatio { ratio: number; numeratorAreaPx: number; denominatorAreaPx: number; }

/** Summed area of the numerators over summed area of the denominators; NaN when there is nothing to divide by. */
export function areaRatio(numerators: Outline[], denominators: Outline[]): AreaRatio {
    const na = summedArea(numerators), da = summedArea(denominators);
    return {ratio: da > 0 ? na / da : NaN, numeratorAreaPx: na, denominatorAreaPx: da};
}

export interface CompositionRow { presetId: string; areaPx: number; count: number; fractionOfParent: number; }

/**
 * What a region is made of: the annotations whose centre lies inside the
 * parent's outline, summed per class, largest first.
 */
export function composition(parent: Outline, candidates: Outline[]): {parentAreaPx: number; rows: CompositionRow[]} | null {
    const outer = parent.rings[0];
    if (!outer || outer.length < 6) return null;
    const byPreset = new Map<string, CompositionRow>();
    for (const c of candidates) {
        if (c.id === parent.id || !c.rings[0]?.length || !(c.areaPx > 0)) continue;
        const centre = centroid(c.rings[0]);
        if (!pointInRing(centre.x, centre.y, outer)) continue;
        const row = byPreset.get(c.presetId) ?? {presetId: c.presetId, areaPx: 0, count: 0, fractionOfParent: NaN};
        row.areaPx += c.areaPx;
        row.count++;
        byPreset.set(c.presetId, row);
    }
    const rows = Array.from(byPreset.values());
    for (const row of rows) row.fractionOfParent = parent.areaPx > 0 ? row.areaPx / parent.areaPx : NaN;
    rows.sort((a, b) => b.areaPx - a.areaPx);
    return {parentAreaPx: parent.areaPx, rows};
}

/** The closest pair between two sets (an annotation is never its own target), or null. */
export function nearestDistance(from: Outline[], targets: Outline[]): {distancePx: number; from: Outline; target: Outline} | null {
    let best: {distancePx: number; from: Outline; target: Outline} | null = null;
    for (const f of from) {
        if (!f.rings[0]?.length) continue;
        for (const t of targets) {
            if (t.id === f.id || !t.rings[0]?.length) continue;
            const d = ringDistance(f.rings[0], t.rings[0], isClosed(f), isClosed(t));
            if (!best || d < best.distancePx) best = {distancePx: d, from: f, target: t};
        }
    }
    return best && Number.isFinite(best.distancePx) ? best : null;
}

/** A hash of an outline, so cached pixel statistics are dropped when the shape changes. */
export function geometryVersion(rings: ArrayLike<number>[]): number {
    let acc = 2166136261 >>> 0;
    const mix = (n: number) => { acc = Math.imul(acc ^ (n | 0), 16777619) >>> 0; };
    mix(rings.length);
    for (const ring of rings) {
        mix(ring.length);
        for (let i = 0; i < ring.length; i++) mix(Math.round(ring[i] * 100));
    }
    return acc;
}
