/**
 * CPU geometry of one chunk, ready for upload.
 *
 * Vertices are stored relative to the chunk origin so float32 keeps sub-pixel
 * precision at deep zoom on 100k+ px slides; the renderer folds the origin into
 * the per-chunk matrix in float64 on the CPU.
 */
import earcut from "./vendor/earcut.js";
import type {AnnotationStore} from "./store";
import type {Chunk} from "./chunks";
import {groupEvenOdd} from "./geometry";
import {KINDS} from "./kinds";

class F32 {
    a: Float32Array;
    n = 0;
    constructor(cap = 1024) { this.a = new Float32Array(cap); }
    push2(x: number, y: number) { this._fit(2); this.a[this.n++] = x; this.a[this.n++] = y; }
    push3(x: number, y: number, z: number) { this._fit(3); this.a[this.n++] = x; this.a[this.n++] = y; this.a[this.n++] = z; }
    push5(a: number, b: number, c: number, d: number, e: number) {
        this._fit(5);
        const v = this.a; let n = this.n;
        v[n++] = a; v[n++] = b; v[n++] = c; v[n++] = d; v[n++] = e;
        this.n = n;
    }
    private _fit(k: number) {
        if (this.n + k > this.a.length) {
            const b = new Float32Array(Math.max(this.a.length * 2, this.n + k));
            b.set(this.a.subarray(0, this.n));
            this.a = b;
        }
    }
    done(): Float32Array { return this.a.slice(0, this.n); }
}

class U32 {
    a: Uint32Array;
    n = 0;
    constructor(cap = 1024) { this.a = new Uint32Array(cap); }
    push(v: number) {
        if (this.n >= this.a.length) {
            const b = new Uint32Array(this.a.length * 2);
            b.set(this.a);
            this.a = b;
        }
        this.a[this.n++] = v;
    }
    done(): Uint32Array { return this.a.slice(0, this.n); }
}

export interface ChunkShapes {
    ox: number;
    oy: number;
    /** Fill vertices (x, y) local. */
    fillPos: Float32Array;
    /** Feature slot per fill vertex. */
    fillSlot: Uint32Array;
    fillIdx: Uint32Array;
    /** Stroke segments: (x0, y0, x1, y1, distanceAlongRing) local. */
    seg: Float32Array;
    segSlot: Uint32Array;
    /**
     * Present when the members were ordered largest first (see buildShapes):
     * member k's size (descending) and the fill-index / segment counts once it
     * is written. The renderer draws only the prefix of members whose size
     * passes `lodPx` — the shader would discard the rest per vertex anyway.
     */
    bySize?: {size: Float32Array; fillEnd: Uint32Array; segEnd: Uint32Array};
}

export interface ChunkDots {
    ox: number;
    oy: number;
    /** (x, y, size) per member, local. */
    dot: Float32Array;
    dotSlot: Uint32Array;
}

export function chunkOrigin(c: Chunk): [number, number] {
    return [Math.floor(c.minX), Math.floor(c.minY)];
}

export function buildDots(store: AnnotationStore, c: Chunk): ChunkDots {
    const [ox, oy] = chunkOrigin(c);
    const dot = new Float32Array(c.count * 3);
    const dotSlot = new Uint32Array(c.count);
    const bb = store.bbox;
    let k = 0;
    for (let i = 0; i < c.count; i++) {
        const s = c.members[i];
        if (!store.type[s]) continue;
        const b = s * 4;
        dot[k * 3] = (bb[b] + bb[b + 2]) * 0.5 - ox;
        dot[k * 3 + 1] = (bb[b + 1] + bb[b + 3]) * 0.5 - oy;
        dot[k * 3 + 2] = Math.max(bb[b + 2] - bb[b], bb[b + 3] - bb[b + 1]);
        dotSlot[k] = s;
        k++;
    }
    return {ox, oy, dot: dot.subarray(0, k * 3), dotSlot: dotSlot.subarray(0, k)};
}

/**
 * Build fills and strokes for every member of a chunk.
 *
 * @param layerRank layer index → stacking rank, so members draw bottom layer first
 */
export function buildShapes(store: AnnotationStore, c: Chunk, layerRank: ArrayLike<number>): ChunkShapes {
    const [ox, oy] = chunkOrigin(c);
    const order = Array.from(c.members.subarray(0, c.count)).filter(s => store.type[s] !== 0);
    const ord = store.hasOrder;
    const bb = store.bbox;
    const sizeOf = (s: number) => Math.max(bb[s * 4 + 2] - bb[s * 4], bb[s * 4 + 3] - bb[s * 4 + 1]);
    // With no explicit stacking and one layer, nothing defines the order inside a
    // chunk, so put the largest first: small shapes land on top of large ones,
    // and the shapes still drawn at a given zoom form a prefix. Zoomed out over a
    // dense slide that prefix is a few percent of the chunk, and the rest never
    // reaches the vertex shader (which would only discard it, see renderer).
    const rank0 = order.length ? (layerRank[store.layer[order[0]]] ?? 0) : 0;
    const bySize = !ord && order.every(s => (layerRank[store.layer[s]] ?? 0) === rank0);
    if (bySize) {
        const keyed = order.map(s => ({s, z: sizeOf(s)}));
        keyed.sort((a, b) => (b.z - a.z) || (a.s - b.s));
        for (let i = 0; i < keyed.length; i++) order[i] = keyed[i].s;
    } else {
        order.sort((a, b) => ((layerRank[store.layer[a]] ?? 0) - (layerRank[store.layer[b]] ?? 0))
            || (ord ? store.orderOf(a) - store.orderOf(b) : 0) || (a - b));
    }
    const sizes = bySize ? new Float32Array(order.length) : null;
    const fillEnd = bySize ? new Uint32Array(order.length) : null;
    const segEnd = bySize ? new Uint32Array(order.length) : null;

    const fillPos = new F32(4096), fillSlot = new U32(2048), fillIdx = new U32(4096);
    const seg = new F32(8192), segSlot = new U32(2048);
    const scratch: number[] = [];

    const addFill = (slot: number, rings: Float32Array[], holesFrom: number) => {
        scratch.length = 0;
        const holes: number[] = [];
        for (let r = 0; r < rings.length; r++) {
            if (r >= holesFrom) holes.push(scratch.length >> 1);
            const ring = rings[r];
            for (let i = 0; i + 1 < ring.length; i += 2) scratch.push(ring[i] - ox, ring[i + 1] - oy);
        }
        if (scratch.length < 6) return;
        const tri = earcut(scratch, holes.length ? holes : null, 2);
        if (!tri.length) return;
        const base = fillPos.n >> 1;
        for (let i = 0; i < scratch.length; i += 2) {
            fillPos.push2(scratch[i], scratch[i + 1]);
            fillSlot.push(slot);
        }
        for (let i = 0; i < tri.length; i++) fillIdx.push(base + tri[i]);
    };

    const addStroke = (slot: number, ring: ArrayLike<number>, closed: boolean) => {
        const n = ring.length >> 1;
        if (n < 2) return;
        let dist = 0;
        const last = closed && n > 2 ? n : n - 1;
        for (let i = 0; i < last; i++) {
            const j = (i + 1) % n;
            const x0 = ring[i * 2] - ox, y0 = ring[i * 2 + 1] - oy;
            const x1 = ring[j * 2] - ox, y1 = ring[j * 2 + 1] - oy;
            seg.push5(x0, y0, x1, y1, dist);
            segSlot.push(slot);
            dist += Math.hypot(x1 - x0, y1 - y0);
        }
    };

    const addSegment = (slot: number, x0: number, y0: number, x1: number, y1: number) => {
        seg.push5(x0 - ox, y0 - oy, x1 - ox, y1 - oy, 0);
        segSlot.push(slot);
    };

    for (let k = 0; k < order.length; k++) {
        const s = order[k];
        if (sizes) {
            // Recorded before the member's geometry: a `continue` below must not skip it.
            sizes[k] = sizeOf(s);
            if (k) { fillEnd![k - 1] = fillIdx.n; segEnd![k - 1] = segSlot.n; }
        }
        const kind = KINDS.get(store.type[s]);
        // Markers and text have no shape geometry: dots and labels draw them.
        if (!kind || kind.base === "marker" || kind.base === "text") continue;
        const count = kind.multiRing ? store.ringCount(s) : Math.min(1, store.ringCount(s));
        const rings: Float32Array[] = [];
        for (let i = 0; i < count; i++) rings.push(store.ringView(s, i));
        if (!rings.length) continue;
        const closed = kind.base === "area";
        if (closed) {
            if (rings.length === 1) addFill(s, rings, 1);
            else for (const g of groupEvenOdd(rings)) addFill(s, [rings[g.outer], ...g.holes.map(h => rings[h])], 1);
        }
        for (const r of rings) addStroke(s, r, closed);
        if (kind.segments) {
            const extra = kind.segments(rings);
            for (let i = 0; i + 3 < extra.length; i += 4) addSegment(s, extra[i], extra[i + 1], extra[i + 2], extra[i + 3]);
        }
    }

    if (sizes && order.length) { fillEnd![order.length - 1] = fillIdx.n; segEnd![order.length - 1] = segSlot.n; }
    return {
        ox, oy,
        fillPos: fillPos.done(), fillSlot: fillSlot.done(), fillIdx: fillIdx.done(),
        seg: seg.done(), segSlot: segSlot.done(),
        ...(sizes ? {bySize: {size: sizes, fillEnd: fillEnd!, segEnd: segEnd!}} : {}),
    };
}

/**
 * Fill indices and stroke segments of a built chunk worth submitting when shapes
 * smaller than `minSize` image px are not drawn: all of them, unless the chunk
 * was built largest first (`bySize`), then the prefix down to `minSize`.
 */
export function drawnCounts(sh: {fillCount: number; segCount: number; bySize?: ChunkShapes["bySize"]},
                            minSize: number): {fill: number; seg: number} {
    const bs = sh.bySize;
    if (!bs || !bs.size.length) return {fill: sh.fillCount, seg: sh.segCount};
    // members [0, lo) have size >= minSize
    let lo = 0, hi = bs.size.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (bs.size[mid] >= minSize) lo = mid + 1; else hi = mid;
    }
    return lo ? {fill: bs.fillEnd[lo - 1], seg: bs.segEnd[lo - 1]} : {fill: 0, seg: 0};
}
