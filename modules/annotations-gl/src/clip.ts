/**
 * Polygon clipping (Clipper2) shared by the vector brush and regions of interest.
 *
 * Clipper works on integer coordinates under a fill rule, so input a
 * floating-point clipper trips over (self-intersecting or zero-area rings,
 * repeated and collinear vertices, rings touching at a vertex) is ordinary
 * input here. Coordinates are image px scaled by `SCALE`.
 *
 * Pure: no DOM, no globals — unit-testable in Node.
 */
import {FillRule, area, areaPaths, intersect, union} from "clipper2-ts";
import type {Path64, Paths64} from "clipper2-ts";

/** Integer units per image pixel. */
export const SCALE = 16;

export type {Path64, Paths64};

export function toPaths(rings: ArrayLike<number>[]): Paths64 {
    const out: Paths64 = [];
    for (const r of rings) {
        if (r.length < 6) continue;
        const p: Path64 = [];
        for (let i = 0; i + 1 < r.length; i += 2) {
            const x = r[i], y = r[i + 1];
            if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
            p.push({x: Math.round(x * SCALE), y: Math.round(y * SCALE)});
        }
        if (p.length >= 3) out.push(p);
    }
    return out;
}

/** Back to flat rings, largest first (so `rings[0]` is a sensible outline), slivers under `minArea` (scaled units²) dropped. */
export function fromPaths(paths: Paths64, minArea = 0): number[][] {
    const sized: {a: number; ring: number[]}[] = [];
    for (const p of paths) {
        if (p.length < 3) continue;
        const a = Math.abs(area(p));
        if (a <= minArea) continue;
        const ring = new Array<number>(p.length * 2);
        for (let i = 0; i < p.length; i++) {
            ring[i * 2] = p[i].x / SCALE;
            ring[i * 2 + 1] = p[i].y / SCALE;
        }
        sized.push({a, ring});
    }
    sized.sort((x, y) => y.a - x.a);
    return sized.map(s => s.ring);
}

/** Even-odd rings as clean, non-overlapping paths (outlines positive, holes negative). */
export function normalizePaths(rings: ArrayLike<number>[]): Paths64 {
    const p = toPaths(rings);
    return p.length ? union(p, FillRule.EvenOdd) : p;
}

/** Union of several normalized regions. */
export function unionPaths(regions: Paths64[]): Paths64 {
    const all: Paths64 = [];
    for (const r of regions) for (const p of r) all.push(p);
    return all.length ? union(all, FillRule.NonZero) : all;
}

/** Area of normalized paths, image px². */
export function pathsAreaPx(paths: Paths64): number {
    return Math.abs(areaPaths(paths)) / (SCALE * SCALE);
}

/**
 * The part of an even-odd area inside a normalized region, as flat rings
 * (largest first). Slivers under a quarter of a pixel are dropped.
 */
export function clipRings(rings: ArrayLike<number>[], region: Paths64): number[][] {
    const subject = normalizePaths(rings);
    if (!subject.length || !region.length) return [];
    return fromPaths(intersect(subject, region, FillRule.NonZero), SCALE * SCALE / 4);
}

/** Area (image px²) of an even-odd area that lies inside a normalized region. */
export function intersectionAreaPx(rings: ArrayLike<number>[], region: Paths64): number {
    const subject = normalizePaths(rings);
    if (!subject.length || !region.length) return 0;
    return pathsAreaPx(intersect(subject, region, FillRule.NonZero));
}
