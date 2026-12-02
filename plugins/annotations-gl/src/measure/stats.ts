/**
 * Intensity statistics over the pixels inside an annotation, and the
 * connected-component labelling behind "objects" and "density".
 *
 * Pure: no DOM, no globals — unit-testable in Node.
 */

export function mean(values: ArrayLike<number>): number {
    const n = values.length;
    if (!n) return NaN;
    let sum = 0;
    for (let i = 0; i < n; i++) sum += values[i];
    return sum / n;
}

/** The k-th smallest value; reorders `arr` in place. */
function quickselect(arr: Float32Array, k: number, lo = 0, hi = arr.length - 1): number {
    while (lo < hi) {
        const pivot = arr[(lo + hi) >> 1];
        let i = lo, j = hi;
        while (i <= j) {
            while (arr[i] < pivot) i++;
            while (arr[j] > pivot) j--;
            if (i <= j) { const t = arr[i]; arr[i] = arr[j]; arr[j] = t; i++; j--; }
        }
        if (k <= j) hi = j;
        else if (k >= i) lo = i;
        else return arr[k];
    }
    return arr[k];
}

export function median(values: ArrayLike<number>): number {
    const n = values.length;
    if (!n) return NaN;
    const buf = Float32Array.from(values as ArrayLike<number>);
    const mid = n >> 1;
    const a = quickselect(buf, mid);
    if (n & 1) return a;
    return (a + quickselect(buf, mid - 1, 0, mid)) / 2;
}

export function histogram(values: ArrayLike<number>, bins: number, range: [number, number] = [0, 255]): {bins: Uint32Array; lo: number; hi: number} {
    const [lo, hi] = range;
    const out = new Uint32Array(bins);
    if (!values.length || hi <= lo) return {bins: out, lo, hi};
    const span = hi - lo;
    for (let i = 0; i < values.length; i++) {
        let idx = ((values[i] - lo) / span) * bins;
        if (idx < 0) idx = 0; else if (idx >= bins) idx = bins - 1;
        out[idx | 0]++;
    }
    return {bins: out, lo, hi};
}

/** Share of values at or above the threshold (0..1). */
export function percentPositive(values: ArrayLike<number>, threshold: number): number {
    const n = values.length;
    if (!n) return NaN;
    let count = 0;
    for (let i = 0; i < n; i++) if (values[i] >= threshold) count++;
    return count / n;
}

/** Otsu's threshold over 0–255 values: the cut that best separates two populations. NaN for one population. */
export function otsuThreshold(values: ArrayLike<number>): number {
    const n = values.length;
    if (!n) return NaN;
    const hist = new Float64Array(256);
    for (let i = 0; i < n; i++) {
        let v = values[i] | 0;
        if (v < 0) v = 0; else if (v > 255) v = 255;
        hist[v]++;
    }
    let sum = 0;
    for (let t = 0; t < 256; t++) sum += t * hist[t];
    let sumB = 0, wB = 0, maxVar = -1, threshold = NaN;
    for (let t = 0; t < 256; t++) {
        wB += hist[t];
        if (wB === 0) continue;
        const wF = n - wB;
        if (wF === 0) break;
        sumB += t * hist[t];
        const mB = sumB / wB, mF = (sum - sumB) / wF;
        const between = wB * wF * (mB - mF) * (mB - mF);
        if (between > maxVar) { maxVar = between; threshold = t; }
    }
    return Number.isFinite(threshold) ? threshold + 1 : NaN;
}

export type Channel = "V" | "L" | "R" | "G" | "B" | "A";

/** RGBA pixels → one intensity per pixel: a colour channel, luminance (`L`) or the brightest channel (`V`). */
export function projectChannel(rgba: ArrayLike<number>, channel: Channel): Float32Array {
    const n = (rgba.length / 4) | 0;
    const out = new Float32Array(n);
    const offset = {R: 0, G: 1, B: 2, A: 3}[channel as "R" | "G" | "B" | "A"];
    if (offset !== undefined) {
        for (let i = 0, j = offset; i < n; i++, j += 4) out[i] = rgba[j];
    } else if (channel === "V") {
        for (let i = 0, j = 0; i < n; i++, j += 4) out[i] = Math.max(rgba[j], rgba[j + 1], rgba[j + 2]);
    } else {
        for (let i = 0, j = 0; i < n; i++, j += 4) out[i] = 0.2126 * rgba[j] + 0.7152 * rgba[j + 1] + 0.0722 * rgba[j + 2];
    }
    return out;
}

export interface ComponentStats {
    count: number;
    /** Cells per component. */
    sizes: Uint32Array;
    /** Boundary cells per component. */
    perimeters: Uint32Array;
    circularities: Float32Array;
    meanArea: number;
    medianArea: number;
}

/**
 * 4-connected components of a binary mask (two passes with union-find), with
 * the size, boundary length and circularity of each.
 */
export function connectedComponents(mask: ArrayLike<number>, width: number, height: number): ComponentStats {
    const n = width * height;
    const labels = new Int32Array(n);
    let parents = new Int32Array(Math.max(64, n >> 3));
    let next = 1;
    const find = (x: number) => {
        while (parents[x] !== x) { parents[x] = parents[parents[x]]; x = parents[x]; }
        return x;
    };
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const idx = y * width + x;
            if (!mask[idx]) continue;
            const up = y > 0 ? labels[idx - width] : 0, left = x > 0 ? labels[idx - 1] : 0;
            if (up && left) {
                const a = find(up), b = find(left);
                if (a !== b) { if (a < b) parents[b] = a; else parents[a] = b; }
                labels[idx] = Math.min(a, b);
            } else if (up || left) {
                labels[idx] = up || left;
            } else {
                if (next >= parents.length) {
                    const grown = new Int32Array(parents.length * 2);
                    grown.set(parents);
                    parents = grown;
                }
                parents[next] = next;
                labels[idx] = next++;
            }
        }
    }
    // Compact the labels to 1..K.
    const remap = new Int32Array(next);
    let count = 0;
    for (let i = 0; i < n; i++) {
        if (!labels[i]) continue;
        const root = find(labels[i]);
        if (!remap[root]) remap[root] = ++count;
        labels[i] = remap[root];
    }
    const sizes = new Uint32Array(count), perimeters = new Uint32Array(count);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const idx = y * width + x, k = labels[idx];
            if (!k) continue;
            sizes[k - 1]++;
            // A cell is on the boundary when any 4-neighbour is outside its component.
            if (y === 0 || labels[idx - width] !== k || y === height - 1 || labels[idx + width] !== k
                || x === 0 || labels[idx - 1] !== k || x === width - 1 || labels[idx + 1] !== k) perimeters[k - 1]++;
        }
    }
    return summarize(sizes, perimeters);
}

function summarize(sizes: Uint32Array, perimeters: Uint32Array): ComponentStats {
    const count = sizes.length;
    const circularities = new Float32Array(count);
    for (let k = 0; k < count; k++) {
        const p = Math.max(3, perimeters[k]);
        circularities[k] = (4 * Math.PI * sizes[k]) / (p * p);
    }
    const sorted = Array.from(sizes).sort((a, b) => a - b);
    return {
        count, sizes, perimeters, circularities,
        meanArea: count ? mean(sizes) : NaN,
        medianArea: count ? sorted[Math.floor(0.5 * (count - 1))] : NaN,
    };
}

/** Components within a size range (cells); `maxSize` 0 means no upper bound. */
export function filterBySize(stats: ComponentStats, minSize = 0, maxSize = 0): ComponentStats {
    if (minSize <= 1 && !maxSize) return stats;
    const keep: number[] = [];
    for (let i = 0; i < stats.sizes.length; i++) {
        if (stats.sizes[i] >= minSize && (!maxSize || stats.sizes[i] <= maxSize)) keep.push(i);
    }
    return summarize(Uint32Array.from(keep, i => stats.sizes[i]), Uint32Array.from(keep, i => stats.perimeters[i]));
}
