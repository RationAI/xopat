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

/** Smallest distance from a vertex of `a` to the outline of `b`. */
function vertexToRing(a: ArrayLike<number>, b: ArrayLike<number>): number {
    const nb = b.length >> 1;
    let min = Infinity;
    for (let k = 0; k + 1 < a.length; k += 2) {
        for (let i = 0, j = nb - 1; i < nb; j = i++) {
            const d = pointToSegment(a[k], a[k + 1], b[j * 2], b[j * 2 + 1], b[i * 2], b[i * 2 + 1]);
            if (d < min) min = d;
        }
    }
    return min;
}

/** Distance between two outlines (vertex to edge, both ways). */
export function ringDistance(a: ArrayLike<number>, b: ArrayLike<number>): number {
    return Math.min(vertexToRing(a, b), vertexToRing(b, a));
}

/** How far a candidate is from a subject: 0 when the subject's centre lies inside it. Null without usable outlines. */
export function proximity(subject: Outline, candidate: Outline): number | null {
    const s = subject.rings[0], c = candidate.rings[0];
    if (!s?.length || !c?.length) return null;
    const centre = centroid(s);
    if (c.length >= 6 && pointInRing(centre.x, centre.y, c)) return 0;
    return ringDistance(s, c);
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
            const d = ringDistance(f.rings[0], t.rings[0]);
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
