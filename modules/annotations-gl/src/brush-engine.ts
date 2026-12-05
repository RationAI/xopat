/**
 * The boolean behind the brush and the other area tools: two interchangeable
 * engines behind one interface.
 *
 * - `vector` (default): polygon clipping on integer coordinates (`brush-vector.ts`).
 *   Exact away from the stroke, no canvas needed.
 * - `raster`: the grid boolean of `brush.ts`, kept as the alternative.
 *
 * Which one a deployment uses is the module's `brushEngine` static meta.
 */
import {vectorEngine} from "./brush-vector";
import {rasterEngine} from "./brush-raster";
import {areaEvenOdd, groupEvenOdd} from "./geometry";

export type BrushMode = "add" | "remove";
export type BrushEngineId = "vector" | "raster";

export interface BrushBegin {
    /** Target rings (even-odd), image px. Empty for a fresh shape. */
    rings: number[][];
    /** Brush radius, image px. */
    radius: number;
    mode: BrushMode;
    /** Image size of about one screen pixel: the resolution the result is built at. */
    cell: number;
}

/** One stroke. Every call returns even-odd rings in image px; empty = nothing is left. */
export interface BrushSession {
    /** Extend the stroke by more centre points (flat image px) and return the shape so far. */
    extend(points: number[]): number[][];
    /** The cleaned final shape: simplified along the stroke, slivers dropped, largest ring first. */
    finish(): number[][];
}

export interface BrushEngine {
    readonly id: BrushEngineId;
    /** Null when the engine cannot run here (the raster one without a 2D canvas). */
    begin(o: BrushBegin): BrushSession | null;
    /** Add a filled shape (even-odd rings) to the target, or cut it out. Null as for `begin`. */
    combine(rings: number[][], shape: number[][], mode: BrushMode, cell: number): number[][] | null;
}

export const BRUSH_ENGINES: Record<BrushEngineId, BrushEngine> = {vector: vectorEngine, raster: rasterEngine};

/**
 * Even-odd rings as separate shapes, each one outline with its holes, largest
 * first. More than one means the rings describe several islands.
 */
export function splitIslands(rings: number[][]): number[][][] {
    const usable = rings.filter(hasThreeVertices);
    if (usable.length < 2) return usable.length ? [usable] : [];
    const parts = groupEvenOdd(usable).map(g => [usable[g.outer], ...g.holes.map(h => usable[h])]);
    if (parts.length < 2) return parts;
    return parts.map(p => ({p, a: areaEvenOdd(p)})).sort((x, y) => y.a - x.a).map(x => x.p);
}

/**
 * At least three distinct vertices on the whole-pixel grid. A ring below that is a
 * sliver of sub-pixel noise: nothing to see, and formats that store integer
 * coordinates (EMPAIA, GeoJSON exports rounded to pixels) would write a
 * degenerate polygon the receiving side rejects.
 */
function hasThreeVertices(r: number[]): boolean {
    if (r.length < 6) return false;
    let fx = Math.round(r[0]), fy = Math.round(r[1]), sx = NaN, sy = NaN;
    for (let i = 2; i + 1 < r.length; i += 2) {
        const x = Math.round(r[i]), y = Math.round(r[i + 1]);
        if (x === fx && y === fy) continue;
        if (Number.isNaN(sx)) { sx = x; sy = y; continue; }
        if (x !== sx || y !== sy) return true;
    }
    return false;
}

/** The engine of a setting value; anything unknown is the default vector engine. */
export function brushEngine(id: unknown): BrushEngine {
    return id === "raster" ? rasterEngine : vectorEngine;
}
