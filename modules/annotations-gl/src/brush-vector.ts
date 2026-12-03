/**
 * Vector brush engine: polygon clipping (Clipper2) instead of a pixel grid.
 *
 * Clipper works on integer coordinates under a fill rule, so input a
 * floating-point clipper trips over (self-intersecting or zero-area rings,
 * repeated and collinear vertices, rings touching at a vertex) is ordinary
 * input here. Coordinates are image px scaled by `SCALE`.
 *
 * The target keeps its own vertices wherever the stroke does not reach: only
 * the stroke is approximated (arcs) and simplified, to about a screen pixel.
 */
import {EndType, FillRule, JoinType, area, difference, inflatePaths, simplifyPaths, union} from "clipper2-ts";
import type {Path64, Paths64} from "clipper2-ts";
import type {BrushEngine, BrushMode, BrushSession} from "./brush-engine";

/** Integer units per image pixel. */
const SCALE = 16;

function toPaths(rings: ArrayLike<number>[]): Paths64 {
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

/** Back to flat rings, largest first (so `rings[0]` is a sensible outline), slivers under `minArea` dropped. */
function fromPaths(paths: Paths64, minArea = 0): number[][] {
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
const normalize = (rings: ArrayLike<number>[]): Paths64 => {
    const p = toPaths(rings);
    return p.length ? union(p, FillRule.EvenOdd) : p;
};

const apply = (subject: Paths64, clip: Paths64, mode: BrushMode): Paths64 => {
    if (!clip.length) return subject;
    if (mode === "add") return subject.length ? union(subject, clip, FillRule.NonZero) : clip;
    return subject.length ? difference(subject, clip, FillRule.NonZero) : subject;
};

export const vectorEngine: BrushEngine = {
    id: "vector",
    begin({rings, radius, mode, cell}) {
        const unit = Math.max(cell, 1e-3) * SCALE;
        const delta = Math.max(radius * SCALE, 1);
        const base = normalize(rings);
        /** The target with the stroke so far: what the user sees while painting. */
        let work = base;
        /** The stroke alone, so the final shape is built from the untouched target and a simplified stroke. */
        let stroke: Paths64 = [];
        let lastX = NaN, lastY = NaN;
        const session: BrushSession = {
            extend(points) {
                const seg: Path64 = [];
                if (!Number.isNaN(lastX)) seg.push({x: lastX, y: lastY});
                for (let i = 0; i + 1 < points.length; i += 2) {
                    const x = Math.round(points[i] * SCALE), y = Math.round(points[i + 1] * SCALE);
                    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
                    const n = seg.length;
                    if (n && seg[n - 1].x === x && seg[n - 1].y === y) continue;
                    seg.push({x, y});
                }
                // Nothing new: the cursor has not left the last point.
                if (!seg.length || (seg.length === 1 && !Number.isNaN(lastX))) return fromPaths(work);
                lastX = seg[seg.length - 1].x;
                lastY = seg[seg.length - 1].y;
                const swept = inflatePaths([seg], delta, JoinType.Round, EndType.Round, 2, Math.max(unit * 0.125, 0.25));
                stroke = stroke.length ? union(stroke, swept, FillRule.NonZero) : swept;
                work = apply(work, swept, mode);
                return fromPaths(work);
            },
            finish() {
                if (!stroke.length) return fromPaths(base);
                // Simplifying may make a path cross itself: one more union repairs it.
                const smooth = union(simplifyPaths(stroke, unit * 0.2, true), FillRule.NonZero);
                return fromPaths(apply(base, smooth.length ? smooth : stroke, mode), 2 * unit * unit);
            },
        };
        return session;
    },
    combine(rings, shape, mode, cell) {
        const unit = Math.max(cell, 1e-3) * SCALE;
        return fromPaths(apply(normalize(rings), normalize(shape), mode), 2 * unit * unit);
    },
};
