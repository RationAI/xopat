/**
 * Raster helpers of the tools that derive a shape from viewport pixels (magic
 * wand, viewport segmentation): colour sampling, flood fill, hole filling and
 * the way from a screen-space mask back to image-space rings.
 *
 * Pure: no DOM, no globals — unit-testable in Node.
 */
import {traceMask} from "../brush";
import {signedArea, simplify} from "../geometry";

/** RGBA pixels, rows from the top-left. */
export interface Frame {
    data: ArrayLike<number>;
    width: number;
    height: number;
}

export interface Region {
    data: Uint8Array;
    bounds: {minX: number; minY: number; maxX: number; maxY: number} | null;
}

/**
 * Average colour of the opaque pixels around a point (a 5×5 neighbourhood by
 * default). One raw pixel is noise; the average is what the eye sees there.
 * Null outside the frame or on a transparent pixel.
 */
export function averageColor(image: Frame, px: number, py: number, radius = 2): [number, number, number, number] | null {
    const {data, width: w, height: h} = image;
    if (!(px >= 0 && py >= 0 && px < w && py < h)) return null;
    if (data[(py * w + px) * 4 + 3] === 0) return null;
    let r = 0, g = 0, b = 0, a = 0, n = 0;
    const y1 = Math.min(h - 1, py + radius), x1 = Math.min(w - 1, px + radius);
    for (let y = Math.max(0, py - radius); y <= y1; y++) {
        for (let x = Math.max(0, px - radius); x <= x1; x++) {
            const i = (y * w + x) * 4;
            if (data[i + 3] === 0) continue;
            r += data[i]; g += data[i + 1]; b += data[i + 2]; a += data[i + 3];
            n++;
        }
    }
    return [r / n, g / n, b / n, a / n];
}

/** Integer points from `from` (excluded) to `to` (included), at most `step` apart. */
export function seedsAlong(from: {x: number; y: number}, to: {x: number; y: number}, step: number): {x: number; y: number}[] {
    const dx = to.x - from.x, dy = to.y - from.y;
    const count = Math.max(1, Math.ceil(Math.hypot(dx, dy) / step));
    const out: {x: number; y: number}[] = [];
    for (let i = 1; i <= count; i++) out.push({x: Math.round(from.x + dx * i / count), y: Math.round(from.y + dy * i / count)});
    return out;
}

const matches = (data: ArrayLike<number>, i: number, s: ArrayLike<number>, tol: number) =>
    data[i + 3] !== 0 && Math.abs(data[i] - s[0]) <= tol && Math.abs(data[i + 1] - s[1]) <= tol
    && Math.abs(data[i + 2] - s[2]) <= tol && Math.abs(data[i + 3] - s[3]) <= tol;

/** The pixel nearest to (px, py) that matches the sample and is not selected yet, or null. */
export function matchingStart(image: Frame, selected: Uint8Array, px: number, py: number, sample: ArrayLike<number>,
                              tolerance: number, radius = 2): {x: number; y: number} | null {
    const {data, width: w, height: h} = image;
    let best: {x: number; y: number} | null = null, bestDistance = Infinity;
    for (let y = Math.max(0, py - radius), y1 = Math.min(h - 1, py + radius); y <= y1; y++) {
        for (let x = Math.max(0, px - radius), x1 = Math.min(w - 1, px + radius); x <= x1; x++) {
            const distance = (x - px) * (x - px) + (y - py) * (y - py);
            if (distance >= bestDistance || selected[y * w + x]) continue;
            if (!matches(data, (y * w + x) * 4, sample, tolerance)) continue;
            best = {x, y};
            bestDistance = distance;
        }
    }
    return best;
}

/**
 * Scanline flood fill: the 4-connected pixels reachable from (px, py) whose
 * every channel is within `tolerance` of `sample`, skipping what `selected`
 * already holds. Returns the filled cells with their bounds and count.
 */
export function floodFill(image: Frame, px: number, py: number, tolerance: number, sample: ArrayLike<number>, selected: Uint8Array):
    {data: Uint8Array; bounds: {minX: number; minY: number; maxX: number; maxY: number}; area: number} | null {
    const {data, width: w, height: h} = image;
    if (!(px >= 0 && py >= 0 && px < w && py < h)) return null;
    const out = new Uint8Array(w * h);
    const ok = (x: number, y: number) => !out[y * w + x] && !selected[y * w + x] && matches(data, (y * w + x) * 4, sample, tolerance);
    if (!ok(px, py)) return null;
    let minX = px, maxX = px, minY = py, maxY = py, area = 0;
    const stack: number[] = [px, py];
    while (stack.length) {
        const y = stack.pop()!, x0 = stack.pop()!;
        if (!ok(x0, y)) continue;
        let xl = x0, xr = x0;
        while (xl > 0 && ok(xl - 1, y)) xl--;
        while (xr < w - 1 && ok(xr + 1, y)) xr++;
        for (let x = xl; x <= xr; x++) out[y * w + x] = 1;
        area += xr - xl + 1;
        if (xl < minX) minX = xl;
        if (xr > maxX) maxX = xr;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        for (const ny of [y - 1, y + 1]) {
            if (ny < 0 || ny >= h) continue;
            // One seed per run of matching pixels on the neighbouring row.
            let run = false;
            for (let x = xl; x <= xr; x++) {
                const hit = ok(x, ny);
                if (hit && !run) stack.push(x, ny);
                run = hit;
            }
        }
    }
    return {data: out, bounds: {minX, minY, maxX, maxY}, area};
}

/**
 * Grow `region` by what a seed at (px, py) reaches. `"leak"`: the fill ran over
 * more than `maxArea` (the tolerance is too wide for this spot) and was not
 * added. `"none"`: nothing new there.
 */
export function growRegion(image: Frame, region: Region, px: number, py: number, tolerance: number, maxArea: number): "added" | "leak" | "none" {
    const w = image.width;
    if (!(px >= 0 && py >= 0 && px < w && py < image.height) || region.data[py * w + px]) return "none";
    const sample = averageColor(image, px, py);
    if (!sample) return "none";
    const start = matchingStart(image, region.data, px, py, sample, tolerance);
    if (!start) return "none";
    const fill = floodFill(image, start.x, start.y, tolerance, sample, region.data);
    if (!fill || !fill.area) return "none";
    if (fill.area > maxArea) return "leak";
    const f = fill.bounds, src = fill.data, dst = region.data;
    for (let y = f.minY; y <= f.maxY; y++) {
        for (let k = y * w + f.minX, end = y * w + f.maxX; k <= end; k++) if (src[k]) dst[k] = 1;
    }
    const b = region.bounds;
    region.bounds = b ? {minX: Math.min(b.minX, f.minX), minY: Math.min(b.minY, f.minY),
        maxX: Math.max(b.maxX, f.maxX), maxY: Math.max(b.maxY, f.maxY)} : {...f};
    return "added";
}

/** Fill the holes of a mask that are closed and at most `maxArea` cells: specks inside a detected region. */
export function fillSmallHoles(mask: {data: Uint8Array; width: number; bounds: {minX: number; minY: number; maxX: number; maxY: number}}, maxArea: number) {
    const {data, width: w, bounds: b} = mask;
    const bw = b.maxX - b.minX + 1, bh = b.maxY - b.minY + 1;
    if (bw < 3 || bh < 3) return;
    const seen = new Uint8Array(bw * bh);
    const stack = new Int32Array(bw * bh);
    const members: number[] = [];
    for (let sy = 0; sy < bh; sy++) {
        for (let sx = 0; sx < bw; sx++) {
            const start = sy * bw + sx;
            if (seen[start] || data[(sy + b.minY) * w + sx + b.minX]) continue;
            let top = 0, open = false;
            members.length = 0;
            stack[top++] = start;
            seen[start] = 1;
            while (top > 0) {
                const k = stack[--top];
                members.push(k);
                const x = k % bw, y = (k - x) / bw;
                if (x === 0 || y === 0 || x === bw - 1 || y === bh - 1) open = true;
                for (let d = 0; d < 4; d++) {
                    const nx = x + (d === 0 ? 1 : d === 1 ? -1 : 0), ny = y + (d === 2 ? 1 : d === 3 ? -1 : 0);
                    if (nx < 0 || ny < 0 || nx >= bw || ny >= bh) continue;
                    const nk = ny * bw + nx;
                    if (seen[nk] || data[(ny + b.minY) * w + nx + b.minX]) continue;
                    seen[nk] = 1;
                    stack[top++] = nk;
                }
            }
            if (open || members.length > maxArea) continue;
            for (const k of members) {
                const x = k % bw;
                data[((k - x) / bw + b.minY) * w + x + b.minX] = 1;
            }
        }
    }
}

type Bounds = {minX: number; minY: number; maxX: number; maxY: number};

/**
 * One separable pass of a square dilation (`erode` false) or erosion over the
 * lines of a `lw`×`lh` window. Cells outside the window are empty.
 */
function morphPass(a: Uint8Array, lw: number, lh: number, r: number, horizontal: boolean, erode: boolean): Uint8Array {
    const out = new Uint8Array(a.length);
    const len = horizontal ? lw : lh, lines = horizontal ? lh : lw;
    const prefix = new Int32Array(len + 1);
    for (let line = 0; line < lines; line++) {
        const at = (i: number) => horizontal ? line * lw + i : i * lw + line;
        for (let i = 0; i < len; i++) prefix[i + 1] = prefix[i] + a[at(i)];
        for (let i = 0; i < len; i++) {
            const lo = i - r, hi = i + r;
            const sum = prefix[Math.min(len - 1, hi) + 1] - prefix[Math.max(0, lo)];
            out[at(i)] = erode ? (lo >= 0 && hi < len && sum === 2 * r + 1 ? 1 : 0) : (sum > 0 ? 1 : 0);
        }
    }
    return out;
}

/**
 * Morphological closing (dilate, then erode) with a (2r+1)² square: fills gaps
 * and notches up to 2r cells wide, so the many small fills of one wand stroke
 * over textured tissue become one region. Computed in a window padded by r
 * around the bounds — past the frame edge too, so a shape the view cuts keeps
 * its edge and nothing grows into the border. Returns a new mask; the input is
 * left alone (it is still the "visited" set of the fills to come).
 */
export function closeMask(mask: {data: Uint8Array; width: number; height: number; bounds: Bounds}, radius: number): Region {
    const {data, width: w, height: h, bounds: b} = mask;
    const r = Math.max(0, Math.floor(radius));
    const x0 = b.minX - r, y0 = b.minY - r;
    const lw = b.maxX - b.minX + 1 + 2 * r, lh = b.maxY - b.minY + 1 + 2 * r;
    let a = new Uint8Array(lw * lh);
    for (let y = b.minY; y <= b.maxY; y++) {
        for (let x = b.minX; x <= b.maxX; x++) if (data[y * w + x]) a[(y - y0) * lw + x - x0] = 1;
    }
    if (r > 0) {
        a = morphPass(a, lw, lh, r, true, false);
        a = morphPass(a, lw, lh, r, false, false);
        a = morphPass(a, lw, lh, r, true, true);
        a = morphPass(a, lw, lh, r, false, true);
    }
    const out = new Uint8Array(w * h);
    let minX = w, minY = h, maxX = -1, maxY = -1;
    for (let y = Math.max(0, y0); y < Math.min(h, y0 + lh); y++) {
        for (let x = Math.max(0, x0); x < Math.min(w, x0 + lw); x++) {
            if (!a[(y - y0) * lw + x - x0]) continue;
            out[y * w + x] = 1;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
        }
    }
    return {data: out, bounds: maxX < 0 ? null : {minX, minY, maxX, maxY}};
}

/**
 * The largest 4-connected component of a mask, as a new mask with its bounds
 * and area; null when the mask is empty. Pieces touching only by a corner are
 * separate: the outline tracer would make separate rings of them anyway.
 */
export function largestComponent(mask: {data: Uint8Array; width: number; bounds: Bounds | null}): (Region & {area: number}) | null {
    const {data, width: w, bounds: b} = mask;
    if (!b) return null;
    const bw = b.maxX - b.minX + 1, bh = b.maxY - b.minY + 1;
    const label = new Int32Array(bw * bh);
    const stack = new Int32Array(bw * bh);
    let best = 0, bestArea = 0, next = 0;
    for (let start = 0; start < bw * bh; start++) {
        const sx0 = start % bw;
        if (label[start] || !data[((start - sx0) / bw + b.minY) * w + sx0 + b.minX]) continue;
        const id = ++next;
        let top = 0, area = 0;
        stack[top++] = start;
        label[start] = id;
        while (top > 0) {
            const k = stack[--top];
            area++;
            const x = k % bw, y = (k - x) / bw;
            for (let d = 0; d < 4; d++) {
                const nx = x + (d === 0 ? 1 : d === 1 ? -1 : 0), ny = y + (d === 2 ? 1 : d === 3 ? -1 : 0);
                if (nx < 0 || ny < 0 || nx >= bw || ny >= bh) continue;
                const nk = ny * bw + nx;
                if (label[nk] || !data[(ny + b.minY) * w + nx + b.minX]) continue;
                label[nk] = id;
                stack[top++] = nk;
            }
        }
        if (area > bestArea) {
            best = id;
            bestArea = area;
        }
    }
    if (!best) return null;
    const out = new Uint8Array(data.length);
    let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;
    for (let k = 0; k < bw * bh; k++) {
        if (label[k] !== best) continue;
        const x = k % bw, y = (k - x) / bw, gx = x + b.minX, gy = y + b.minY;
        out[gy * w + gx] = 1;
        if (gx < minX) minX = gx;
        if (gx > maxX) maxX = gx;
        if (gy < minY) minY = gy;
        if (gy > maxY) maxY = gy;
    }
    return {data: out, bounds: {minX, minY, maxX, maxY}, area: bestArea};
}

/** Cells of a frame whose alpha is above `threshold`, with their bounds (null when none). */
export function alphaMask(image: Frame, threshold = 10): Region {
    const {data, width: w, height: h} = image;
    const out = new Uint8Array(w * h);
    let minX = w, minY = h, maxX = -1, maxY = -1;
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            if (data[(y * w + x) * 4 + 3] <= threshold) continue;
            out[y * w + x] = 1;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
        }
    }
    return {data: out, bounds: maxX < 0 ? null : {minX, minY, maxX, maxY}};
}

/**
 * Outlines of a screen-space mask as image-space rings (outer boundaries and
 * holes alike, even-odd). `toImage` maps a mask-grid vertex to image pixels,
 * so a rotated view comes out right; `tolerance` (grid cells) smooths the
 * staircase of the pixel grid.
 */
export function maskOutlines(mask: {w: number; h: number; data: Uint8Array}, toImage: (gx: number, gy: number) => [number, number],
                             tolerance = 0.75, minArea = 4): number[][] {
    const out: number[][] = [];
    for (const g of traceMask(mask)) {
        if (Math.abs(signedArea(g)) < minArea) continue;
        const closed = g.concat([g[0], g[1]]);
        const s = simplify(closed, tolerance);
        s.length -= 2;
        if (s.length < 6) continue;
        const ring: number[] = new Array(s.length);
        for (let i = 0; i < s.length; i += 2) {
            const [x, y] = toImage(s[i], s[i + 1]);
            ring[i] = x;
            ring[i + 1] = y;
        }
        out.push(ring);
    }
    out.sort((a, b) => Math.abs(signedArea(b)) - Math.abs(signedArea(a)));
    return out;
}

/** Does an outline (grid vertices) run along all four edges of a `w`×`h` frame — a "shape" that is just the viewport. */
export function coversFrame(ring: ArrayLike<number>, w: number, h: number, margin = 2): boolean {
    let left = false, right = false, top = false, bottom = false;
    for (let i = 0; i + 1 < ring.length; i += 2) {
        if (ring[i] <= margin) left = true;
        if (ring[i] >= w - margin) right = true;
        if (ring[i + 1] <= margin) top = true;
        if (ring[i + 1] >= h - margin) bottom = true;
    }
    return left && right && top && bottom;
}

/** Largest pure 1-2-5 decade value ≤ v (1, 2, 5, 10, 20, 50, …); 0 for a non-positive v. */
export function snap125(v: number): number {
    if (!(v > 0)) return 0;
    const decade = Math.floor(Math.log10(v));
    const m = v / Math.pow(10, decade);
    return (m >= 5 ? 5 : m >= 2 ? 2 : 1) * Math.pow(10, decade);
}
