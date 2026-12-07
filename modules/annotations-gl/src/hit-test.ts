/**
 * CPU picking over the column store. Broad phase: chunk bounds, then member
 * boxes. Narrow phase: exact geometry with a screen-constant tolerance, so thin
 * polylines and lines remain clickable at any zoom.
 */
import type {AnnotationStore} from "./store";
import type {ChunkIndex} from "./chunks";
import {KINDS, containsKind} from "./kinds";
import {boxInsideRing, pointInRing} from "./geometry";

export interface HitOptions {
    /** Tolerance in image pixels. */
    tol: number;
    /** Extra radius of point markers, image pixels. */
    pointRadius: number;
    /** Return false to skip a slot (hidden layer, filtered…). */
    accept?: (slot: number) => boolean;
    /** Layer index → stacking rank; higher draws on top. */
    layerRank?: ArrayLike<number>;
}

export function containsPoint(store: AnnotationStore, s: number, x: number, y: number, tol: number, pointRadius: number): boolean {
    const kind = KINDS.get(store.type[s]);
    if (!kind) return false;
    const n = kind.multiRing ? store.ringCount(s) : Math.min(1, store.ringCount(s));
    const rings: Float32Array[] = [];
    for (let i = 0; i < n; i++) rings.push(store.ringView(s, i));
    return containsKind(kind, rings, x, y, tol, pointRadius);
}

/** All slots under the point, topmost first. */
export function hitTest(store: AnnotationStore, chunks: ChunkIndex, x: number, y: number, o: HitOptions): number[] {
    const pad = o.tol + o.pointRadius;
    const out: number[] = [];
    const bb = store.bbox;
    for (const c of chunks.query(x - pad, y - pad, x + pad, y + pad)) {
        for (let i = 0; i < c.count; i++) {
            const s = c.members[i];
            if (!store.type[s]) continue;
            const b = s * 4;
            if (x < bb[b] - pad || x > bb[b + 2] + pad || y < bb[b + 1] - pad || y > bb[b + 3] + pad) continue;
            if (o.accept && !o.accept(s)) continue;
            if (containsPoint(store, s, x, y, o.tol, o.pointRadius)) out.push(s);
        }
    }
    const rank = o.layerRank;
    const ord = store.hasOrder;
    out.sort((a, b) => ((rank ? rank[store.layer[b]] - rank[store.layer[a]] : 0))
        || (ord ? store.orderOf(b) - store.orderOf(a) : 0) || (b - a));
    return out;
}

/**
 * A selection region in image pixels: the rectangle itself, or — with `ring` —
 * the closed outline (a lasso) the rectangle is the bounding box of.
 */
export interface Region {
    minX: number; minY: number; maxX: number; maxY: number;
    ring?: ArrayLike<number>;
}

/**
 * Slots lying entirely within the region.
 *
 * Built for bulk selection over millions: a chunk wholly inside the region
 * contributes all its members without a per-member test, a rectangle is decided
 * from the box columns alone, and a lasso reads geometry only for the members
 * its outline actually passes near. For those, "within" means every vertex is
 * inside the lasso.
 */
export function regionQuery(store: AnnotationStore, chunks: ChunkIndex, region: Region,
                            accept?: (slot: number) => boolean): number[] {
    const {minX, minY, maxX, maxY, ring} = region;
    const out: number[] = [];
    if (!(maxX >= minX) || !(maxY >= minY) || (ring && ring.length < 6)) return out;
    const bb = store.bbox;
    for (const c of chunks.query(minX, minY, maxX, maxY)) {
        if (!c.count) continue;
        const boxed = c.minX >= minX && c.minY >= minY && c.maxX <= maxX && c.maxY <= maxY;
        const whole = boxed && (!ring || boxInsideRing(ring, c.minX, c.minY, c.maxX, c.maxY));
        for (let i = 0; i < c.count; i++) {
            const s = c.members[i];
            if (!store.type[s]) continue;
            if (!whole) {
                const b = s * 4;
                const x0 = bb[b], y0 = bb[b + 1], x1 = bb[b + 2], y1 = bb[b + 3];
                if (x0 < minX || y0 < minY || x1 > maxX || y1 > maxY) continue;
                if (ring && !boxInsideRing(ring, x0, y0, x1, y1) && !verticesInside(store, s, ring, x0, y0, x1, y1)) continue;
            }
            if (accept && !accept(s)) continue;
            out.push(s);
        }
    }
    return out;
}

function verticesInside(store: AnnotationStore, s: number, ring: ArrayLike<number>,
                        x0: number, y0: number, x1: number, y1: number): boolean {
    const n = store.ringCount(s);
    let seen = false;
    for (let i = 0; i < n; i++) {
        const r = store.ringView(s, i);
        for (let k = 0; k + 1 < r.length; k += 2) {
            if (!pointInRing(r[k], r[k + 1], ring)) return false;
            seen = true;
        }
    }
    // Kinds without stored vertices (text) are judged by their box corners.
    return seen || (pointInRing(x0, y0, ring) && pointInRing(x1, y0, ring) && pointInRing(x1, y1, ring) && pointInRing(x0, y1, ring));
}

/** Slots whose box centre lies inside the rectangle. */
export function boxQuery(store: AnnotationStore, chunks: ChunkIndex,
                         minX: number, minY: number, maxX: number, maxY: number,
                         accept?: (slot: number) => boolean, limit = Infinity): number[] {
    const out: number[] = [];
    const bb = store.bbox;
    for (const c of chunks.query(minX, minY, maxX, maxY)) {
        for (let i = 0; i < c.count; i++) {
            const s = c.members[i];
            if (!store.type[s]) continue;
            const b = s * 4;
            const cx = (bb[b] + bb[b + 2]) / 2, cy = (bb[b + 1] + bb[b + 3]) / 2;
            if (cx < minX || cx > maxX || cy < minY || cy > maxY) continue;
            if (accept && !accept(s)) continue;
            out.push(s);
            if (out.length >= limit) return out;
        }
    }
    return out;
}
