/**
 * Free-form brush, raster engine: add to / subtract from an area shape. The
 * alternative to the default vector engine (see `brush-engine.ts`); the tracer
 * also serves the tools that outline a pixel mask.
 *
 * Raster boolean: the target is filled (even-odd) and the brush stroke painted
 * over (or erased from) it on a grid whose cell is about one screen pixel, then
 * the result is traced back to rings along pixel edges and simplified. Any
 * self-touching or holed input is fine, at the price of re-sampling the whole
 * outline. The grid is capped at MAX_CELLS; past that the cell grows (and the
 * result coarsens), which only happens for shapes much larger than the screen.
 */
import {areaEvenOdd, simplify, signedArea} from "./geometry";
import type {Ring} from "./geometry";

export const MAX_CELLS = 2048 * 2048;

export interface BrushInput {
    /** Target rings (even-odd), image px. Empty for a fresh shape. */
    rings: Ring[];
    /** Brush centre path, flat image px. Empty when only `shape` is applied. */
    path: number[];
    /** A filled shape (even-odd rings, image px) added to or cut out of the target, like a stroke of any outline. */
    shape?: Ring[];
    /** Brush radius, image px. */
    radius: number;
    mode: "add" | "remove";
    /** Desired cell size, image px (≈ one screen pixel). */
    cell: number;
}

export interface Mask {
    w: number;
    h: number;
    data: Uint8Array;
    x0: number;
    y0: number;
    cell: number;
}

function makeCanvas(w: number, h: number): {ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D} | null {
    if (typeof OffscreenCanvas !== "undefined") {
        const c = new OffscreenCanvas(w, h);
        const ctx = c.getContext("2d", {willReadFrequently: true}) as OffscreenCanvasRenderingContext2D | null;
        return ctx ? {ctx} : null;
    }
    if (typeof document !== "undefined") {
        const c = document.createElement("canvas");
        c.width = w; c.height = h;
        const ctx = c.getContext("2d", {willReadFrequently: true});
        return ctx ? {ctx} : null;
    }
    return null;
}

/** Rasterize target ⊕ brush. Null when no 2D canvas is available. */
export function rasterize(input: BrushInput): Mask | null {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const r of input.rings) for (let i = 0; i + 1 < r.length; i += 2) {
        minX = Math.min(minX, r[i]); maxX = Math.max(maxX, r[i]);
        minY = Math.min(minY, r[i + 1]); maxY = Math.max(maxY, r[i + 1]);
    }
    if (input.mode === "add") {
        for (let i = 0; i + 1 < input.path.length; i += 2) {
            minX = Math.min(minX, input.path[i] - input.radius); maxX = Math.max(maxX, input.path[i] + input.radius);
            minY = Math.min(minY, input.path[i + 1] - input.radius); maxY = Math.max(maxY, input.path[i + 1] + input.radius);
        }
        for (const r of input.shape ?? []) for (let i = 0; i + 1 < r.length; i += 2) {
            minX = Math.min(minX, r[i]); maxX = Math.max(maxX, r[i]);
            minY = Math.min(minY, r[i + 1]); maxY = Math.max(maxY, r[i + 1]);
        }
    }
    if (!Number.isFinite(minX)) return null;
    let cell = Math.max(input.cell, 1e-3);
    const extentW = maxX - minX, extentH = maxY - minY;
    if ((extentW / cell + 4) * (extentH / cell + 4) > MAX_CELLS) {
        cell = Math.sqrt((extentW * extentH) / MAX_CELLS) * 1.05 + 1e-6;
        cell = Math.max(cell, extentW / 4000, extentH / 4000);
    }
    const x0 = minX - 2 * cell, y0 = minY - 2 * cell;
    const w = Math.max(1, Math.ceil(extentW / cell) + 4);
    const h = Math.max(1, Math.ceil(extentH / cell) + 4);
    const cv = makeCanvas(w, h);
    if (!cv) return null;
    const ctx = cv.ctx;
    ctx.setTransform(1 / cell, 0, 0, 1 / cell, -x0 / cell, -y0 / cell);
    ctx.fillStyle = "#fff";
    ctx.strokeStyle = "#fff";
    if (input.rings.length) {
        ctx.beginPath();
        for (const r of input.rings) {
            if (r.length < 6) continue;
            ctx.moveTo(r[0], r[1]);
            for (let i = 2; i + 1 < r.length; i += 2) ctx.lineTo(r[i], r[i + 1]);
            ctx.closePath();
        }
        ctx.fill("evenodd");
    }
    ctx.globalCompositeOperation = input.mode === "add" ? "source-over" : "destination-out";
    if (input.shape?.length) {
        ctx.beginPath();
        for (const r of input.shape) {
            if (r.length < 6) continue;
            ctx.moveTo(r[0], r[1]);
            for (let i = 2; i + 1 < r.length; i += 2) ctx.lineTo(r[i], r[i + 1]);
            ctx.closePath();
        }
        ctx.fill("evenodd");
    }
    const p = input.path;
    if (p.length >= 2) {
        ctx.lineWidth = input.radius * 2;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.beginPath();
        ctx.moveTo(p[0], p[1]);
        if (p.length === 2) ctx.lineTo(p[0] + 1e-3, p[1]);
        for (let i = 2; i + 1 < p.length; i += 2) ctx.lineTo(p[i], p[i + 1]);
        ctx.stroke();
    }
    const img = ctx.getImageData(0, 0, w, h).data;
    const data = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) data[i] = img[i * 4 + 3] > 127 ? 1 : 0;
    return {w, h, data, x0, y0, cell};
}

const DX = [1, 0, -1, 0];
const DY = [0, 1, 0, -1];

/**
 * Crack-following boundary tracer. Every pixel side between inside and outside
 * is a directed edge with the inside on its right (y down), so outer boundaries
 * come out clockwise and holes counter-clockwise. At a saddle vertex the right
 * turn is taken, which separates diagonally touching regions (4-connectivity).
 * Returns rings in grid-vertex coordinates, collinear vertices removed.
 */
export function traceMask(mask: {w: number; h: number; data: Uint8Array}): number[][] {
    const {w, h, data} = mask;
    const at = (x: number, y: number) => (x >= 0 && y >= 0 && x < w && y < h ? data[y * w + x] : 0);
    const VW = w + 1;
    // Up to two outgoing edges per vertex: direction codes, 255 = none.
    const out1 = new Uint8Array((w + 1) * (h + 1)).fill(255);
    const out2 = new Uint8Array((w + 1) * (h + 1)).fill(255);
    let edges = 0;
    const addEdge = (vx: number, vy: number, dir: number) => {
        const v = vy * VW + vx;
        if (out1[v] === 255) out1[v] = dir; else out2[v] = dir;
        edges++;
    };
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            if (!data[y * w + x]) continue;
            if (!at(x, y - 1)) addEdge(x, y, 0);         // top: → right
            if (!at(x + 1, y)) addEdge(x + 1, y, 1);     // right: ↓
            if (!at(x, y + 1)) addEdge(x + 1, y + 1, 2); // bottom: ←
            if (!at(x - 1, y)) addEdge(x, y + 1, 3);     // left: ↑
        }
    }
    const rings: number[][] = [];
    if (!edges) return rings;
    /** Remove and return an outgoing edge of `v`, the preferred direction if present. */
    const take = (v: number, preferred: number): number => {
        const a = out1[v], b = out2[v];
        if (b === 255) { out1[v] = 255; return a; }
        if (b === preferred) { out2[v] = 255; return b; }
        out1[v] = b; out2[v] = 255;
        return a;
    };
    const trace = (v0: number) => {
        const ring: number[] = [];
        let vx = v0 % VW, vy = (v0 / VW) | 0;
        let dir = take(v0, 255);
        const firstDir = dir;
        let prevDir = -1;
        let guard = edges + 4;
        while (guard-- > 0) {
            if (dir !== prevDir) ring.push(vx, vy);
            prevDir = dir;
            vx += DX[dir];
            vy += DY[dir];
            const v = vy * VW + vx;
            // Back at the start (its only edge is consumed) — the loop is closed.
            if (out1[v] === 255) break;
            dir = take(v, (dir + 1) & 3);
        }
        // The start vertex is mid-side when the loop enters it going the same way.
        if (prevDir === firstDir && ring.length >= 2) ring.splice(0, 2);
        if (ring.length >= 6) rings.push(ring);
    };
    // Start every loop at a vertex it passes alone, so a saddle is never a seam.
    for (let v = 0; v < out1.length; v++) {
        while (out1[v] !== 255 && out2[v] === 255) trace(v);
    }
    for (let v = 0; v < out1.length; v++) {
        while (out1[v] !== 255) trace(v);
    }
    return rings;
}

/**
 * Outlines of a binary mask as even-odd rings in image px (empty when the mask
 * is blank). `x0`/`y0` is the image position of the mask's top-left corner and
 * `cell` the image size of one mask cell.
 */
export function maskToRings(mask: Mask): number[][] {
    const grid = traceMask(mask);
    const minArea = 2; // cells²
    const out: number[][] = [];
    for (const g of grid) {
        if (Math.abs(signedArea(g)) < minArea) continue;
        const ring: number[] = new Array(g.length);
        for (let i = 0; i < g.length; i += 2) {
            ring[i] = mask.x0 + g[i] * mask.cell;
            ring[i + 1] = mask.y0 + g[i + 1] * mask.cell;
        }
        // Close for simplification so the seam vertex can be dropped too.
        ring.push(ring[0], ring[1]);
        const s = simplify(ring, mask.cell * 0.75);
        s.length -= 2;
        if (s.length >= 6) out.push(s);
    }
    // Outer rings first, largest first, so `rings[0]` is a sensible outline.
    out.sort((a, b) => Math.abs(signedArea(b)) - Math.abs(signedArea(a)));
    return out;
}

/**
 * Apply a brush stroke. Returns even-odd rings in image px (empty = the shape
 * was erased entirely), or null when rasterization is unavailable.
 */
export function applyBrush(input: BrushInput): number[][] | null {
    const mask = rasterize(input);
    return mask ? maskToRings(mask) : null;
}

/** Area under the even-odd rule, re-exported for callers measuring the result. */
export const resultArea = areaEvenOdd;
