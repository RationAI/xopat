/**
 * Adaptive spatial chunking.
 *
 * Annotations are partitioned by a kd-tree over their bbox centres into leaf
 * chunks of at most `capacity` members. A chunk is the unit of
 *  - culling (its bounds are the union of member boxes),
 *  - GPU geometry (one set of buffers per chunk), and
 *  - incremental rebuild (an edit re-tessellates one chunk, never the slide).
 *
 * Splitting by count rather than by fixed tiles bounds the rebuild cost of a
 * chunk no matter how dense the slide is — a 2 048-member chunk costs a few ms
 * to re-tessellate whether it covers a nucleus cluster or a whole sparse slide.
 */
import type {AnnotationStore} from "./store";

export interface Chunk {
    id: number;
    members: Uint32Array;
    count: number;
    /** Union of member boxes (may be loose after removals until the next rebuild). */
    minX: number; minY: number; maxX: number; maxY: number;
    /** Largest member box dimension: chunks with only tiny members draw as dots. */
    maxSize: number;
    /**
     * Bounds of the member box *centres*. Density is judged on these: the union
     * box above is inflated by a single slide-wide member.
     */
    cMinX: number; cMinY: number; cMaxX: number; cMaxY: number;
    /**
     * Density statistics, owned by the layer (`density.ts`): drawable members,
     * drawable markers among them, and the median member size. `drawn < 0` means
     * stale; the index resets it whenever membership changes.
     */
    drawn: number;
    drawnPoints: number;
    medSize: number;
    /** Geometry must be (re)built before it is drawn as shapes. */
    dirty: boolean;
    /** Dot buffer must be rebuilt. */
    dotsDirty: boolean;
    /** Renderer-owned GPU state. */
    gpu: any;
    /** Last frame the chunk was visible (for GPU eviction). */
    lastSeen: number;
    removed?: boolean;
}

export type KdNode =
    | {leaf: false; axis: 0 | 1; split: number; lo: KdNode; hi: KdNode}
    | {leaf: true; chunk: Chunk};

export class ChunkIndex {
    readonly capacity: number;
    private _chunks: Chunk[] = [];
    private _root: KdNode | null = null;
    private _nextId = 1;
    /** slot → chunk id (0 = none) */
    private _slotChunk = new Int32Array(0);
    /** slot → position in chunk.members */
    private _slotPos = new Uint32Array(0);
    private _byId = new Map<number, Chunk>();
    /** Bumped when the chunk set changes (split, rebuild, clear). */
    revision = 0;

    constructor(private store: AnnotationStore, capacity = 2048) {
        this.capacity = Math.max(64, capacity | 0);
    }

    get chunks(): readonly Chunk[] { return this._chunks; }

    /** The kd-tree, for read-only traversal (density planning aggregates over it). */
    get root(): KdNode | null { return this._root; }

    chunkOf(slot: number): Chunk | undefined {
        if (slot >= this._slotChunk.length) return undefined;
        return this._byId.get(this._slotChunk[slot]);
    }

    private _ensureSlots(n: number) {
        if (n <= this._slotChunk.length) return;
        const cap = Math.max(n, Math.ceil(this._slotChunk.length * 1.5), 1024);
        const a = new Int32Array(cap); a.set(this._slotChunk); this._slotChunk = a;
        const b = new Uint32Array(cap); b.set(this._slotPos); this._slotPos = b;
    }

    private _newChunk(members: Uint32Array, count: number): Chunk {
        const c: Chunk = {
            id: this._nextId++, members, count,
            minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity, maxSize: 0,
            cMinX: Infinity, cMinY: Infinity, cMaxX: -Infinity, cMaxY: -Infinity,
            drawn: -1, drawnPoints: 0, medSize: 0,
            dirty: true, dotsDirty: true, gpu: null, lastSeen: -1,
        };
        for (let i = 0; i < count; i++) {
            const s = members[i];
            this._slotChunk[s] = c.id;
            this._slotPos[s] = i;
        }
        this.recomputeBounds(c);
        this._chunks.push(c);
        this._byId.set(c.id, c);
        return c;
    }

    recomputeBounds(c: Chunk) {
        const bb = this.store.bbox;
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, maxSize = 0;
        let cMinX = Infinity, cMinY = Infinity, cMaxX = -Infinity, cMaxY = -Infinity;
        for (let i = 0; i < c.count; i++) {
            const b = c.members[i] * 4;
            const x0 = bb[b], y0 = bb[b + 1], x1 = bb[b + 2], y1 = bb[b + 3];
            if (x0 < minX) minX = x0;
            if (y0 < minY) minY = y0;
            if (x1 > maxX) maxX = x1;
            if (y1 > maxY) maxY = y1;
            const sz = Math.max(x1 - x0, y1 - y0);
            if (sz > maxSize) maxSize = sz;
            const cx = (x0 + x1) * 0.5, cy = (y0 + y1) * 0.5;
            if (cx < cMinX) cMinX = cx;
            if (cy < cMinY) cMinY = cy;
            if (cx > cMaxX) cMaxX = cx;
            if (cy > cMaxY) cMaxY = cy;
        }
        c.minX = minX; c.minY = minY; c.maxX = maxX; c.maxY = maxY; c.maxSize = maxSize;
        c.cMinX = cMinX; c.cMinY = cMinY; c.cMaxX = cMaxX; c.cMaxY = cMaxY;
        c.drawn = -1;
    }

    /** Widen a chunk's centre bounds by one member (they only ever grow until the next rebuild). */
    private _widenCentre(c: Chunk, slot: number) {
        const cx = this._center(slot, 0), cy = this._center(slot, 1);
        if (cx < c.cMinX) c.cMinX = cx;
        if (cy < c.cMinY) c.cMinY = cy;
        if (cx > c.cMaxX) c.cMaxX = cx;
        if (cy > c.cMaxY) c.cMaxY = cy;
        c.drawn = -1;
    }

    /** Drop everything and partition the store's live slots from scratch. */
    rebuild(onRemoved?: (c: Chunk) => void) {
        for (const c of this._chunks) { c.removed = true; onRemoved?.(c); }
        this._chunks = [];
        this._byId.clear();
        this._ensureSlots(this.store.capacity);
        this._slotChunk.fill(0);
        const live: number[] = [];
        for (const s of this.store.slots()) live.push(s);
        if (!live.length) {
            this._root = null;
            this.revision++;
            return;
        }
        const slots = Uint32Array.from(live);
        this._root = this._partition(slots, 0, slots.length, 0);
        this.revision++;
    }

    private _center(slot: number, axis: number): number {
        const b = slot * 4 + axis;
        return (this.store.bbox[b] + this.store.bbox[b + 2]) * 0.5;
    }

    /** Recursive median split; builds leaves of ≤ capacity members. */
    private _partition(slots: Uint32Array, lo: number, hi: number, depth: number): KdNode {
        const n = hi - lo;
        if (n <= this.capacity || depth > 40) {
            const members = new Uint32Array(Math.max(this.capacity, n) * 2);
            members.set(slots.subarray(lo, hi));
            return {leaf: true, chunk: this._newChunk(members, n)};
        }
        // Split the axis with the larger spread of centres.
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (let i = lo; i < hi; i++) {
            const x = this._center(slots[i], 0), y = this._center(slots[i], 1);
            if (x < minX) minX = x; if (x > maxX) maxX = x;
            if (y < minY) minY = y; if (y > maxY) maxY = y;
        }
        const axis: 0 | 1 = (maxX - minX) >= (maxY - minY) ? 0 : 1;
        const mid = lo + (n >> 1);
        this._select(slots, lo, hi - 1, mid, axis);
        const split = this._center(slots[mid], axis);
        return {
            leaf: false, axis, split,
            lo: this._partition(slots, lo, mid, depth + 1),
            hi: this._partition(slots, mid, hi, depth + 1),
        };
    }

    /** Floyd–Rivest-free quickselect: slots[k] becomes the k-th by centre on `axis`. */
    private _select(a: Uint32Array, left: number, right: number, k: number, axis: number) {
        while (right > left) {
            const pivot = this._center(a[(left + right) >> 1], axis);
            let i = left, j = right;
            while (i <= j) {
                while (this._center(a[i], axis) < pivot) i++;
                while (this._center(a[j], axis) > pivot) j--;
                if (i <= j) {
                    const t = a[i]; a[i] = a[j]; a[j] = t;
                    i++; j--;
                }
            }
            if (k <= j) right = j;
            else if (k >= i) left = i;
            else return;
        }
    }

    private _leafFor(slot: number): {leaf: KdNode & {leaf: true}; parent: KdNode | null; side: "lo" | "hi" | null} {
        let node = this._root!;
        let parent: KdNode | null = null;
        let side: "lo" | "hi" | null = null;
        while (!node.leaf) {
            parent = node;
            if (this._center(slot, node.axis) < node.split) { side = "lo"; node = node.lo; }
            else { side = "hi"; node = node.hi; }
        }
        return {leaf: node as KdNode & {leaf: true}, parent, side};
    }

    /** Index newly added slots. Returns chunks that changed. */
    insert(slots: number[]): Set<Chunk> {
        const touched = new Set<Chunk>();
        if (!slots.length) return touched;
        this._ensureSlots(this.store.capacity);
        if (!this._root) {
            this.rebuild();
            for (const c of this._chunks) touched.add(c);
            return touched;
        }
        for (const s of slots) {
            if (!this.store.isLive(s)) continue;
            // Already indexed (a rebuild in the same batch picked it up).
            const existing = this._byId.get(this._slotChunk[s]);
            if (existing) { touched.add(existing); continue; }
            const {leaf} = this._leafFor(s);
            const c = leaf.chunk;
            if (c.count >= c.members.length) {
                const m = new Uint32Array(c.members.length * 2);
                m.set(c.members);
                c.members = m;
            }
            this._slotChunk[s] = c.id;
            this._slotPos[s] = c.count;
            c.members[c.count++] = s;
            const b = s * 4, bb = this.store.bbox;
            if (bb[b] < c.minX) c.minX = bb[b];
            if (bb[b + 1] < c.minY) c.minY = bb[b + 1];
            if (bb[b + 2] > c.maxX) c.maxX = bb[b + 2];
            if (bb[b + 3] > c.maxY) c.maxY = bb[b + 3];
            c.maxSize = Math.max(c.maxSize, bb[b + 2] - bb[b], bb[b + 3] - bb[b + 1]);
            this._widenCentre(c, s);
            c.dirty = c.dotsDirty = true;
            touched.add(c);
        }
        // Split leaves that grew past twice the capacity.
        for (const c of Array.from(touched)) {
            if (c.count > this.capacity * 2) {
                touched.delete(c);
                for (const n of this._splitLeaf(c)) touched.add(n);
            }
        }
        if (touched.size) this.revision++;
        return touched;
    }

    /** Locate a chunk's leaf by identity (descent by centre is ambiguous on split ties). */
    private _findLeaf(c: Chunk): {parent: KdNode | null; side: "lo" | "hi" | null} | null {
        if (!this._root) return null;
        const stack: {node: KdNode; parent: KdNode | null; side: "lo" | "hi" | null}[] =
            [{node: this._root, parent: null, side: null}];
        while (stack.length) {
            const e = stack.pop()!;
            if (e.node.leaf) {
                if (e.node.chunk === c) return {parent: e.parent, side: e.side};
                continue;
            }
            stack.push({node: e.node.lo, parent: e.node, side: "lo"}, {node: e.node.hi, parent: e.node, side: "hi"});
        }
        return null;
    }

    private _splitLeaf(c: Chunk): Chunk[] {
        const found = this._findLeaf(c);
        if (!found) return [c];
        const {parent, side} = found;
        const slots = c.members.slice(0, c.count);
        this._retire(c);
        const before = this._chunks.length;
        const node = this._partition(slots, 0, slots.length, 0);
        if (!parent) this._root = node;
        else (parent as any)[side!] = node;
        return this._chunks.slice(before);
    }

    /** Called with the chunk retired by a split, so its GPU state is freed. */
    onRetire: ((c: Chunk) => void) | null = null;

    private _retire(c: Chunk) {
        c.removed = true;
        this._byId.delete(c.id);
        const i = this._chunks.indexOf(c);
        if (i >= 0) this._chunks.splice(i, 1);
        this.onRetire?.(c);
    }

    /** Un-index removed slots. */
    remove(slots: number[]): Set<Chunk> {
        const touched = new Set<Chunk>();
        for (const s of slots) {
            if (s >= this._slotChunk.length) continue;
            const c = this._byId.get(this._slotChunk[s]);
            if (!c) continue;
            const pos = this._slotPos[s];
            const last = c.members[c.count - 1];
            c.members[pos] = last;
            this._slotPos[last] = pos;
            c.count--;
            c.drawn = -1;
            this._slotChunk[s] = 0;
            c.dirty = c.dotsDirty = true;
            touched.add(c);
        }
        return touched;
    }

    /** Mark chunks of updated slots dirty and widen their bounds. */
    update(slots: number[], geometry: boolean): Set<Chunk> {
        const touched = new Set<Chunk>();
        const bb = this.store.bbox;
        for (const s of slots) {
            const c = this.chunkOf(s);
            if (!c) continue;
            if (geometry) {
                const b = s * 4;
                if (bb[b] < c.minX) c.minX = bb[b];
                if (bb[b + 1] < c.minY) c.minY = bb[b + 1];
                if (bb[b + 2] > c.maxX) c.maxX = bb[b + 2];
                if (bb[b + 3] > c.maxY) c.maxY = bb[b + 3];
                c.maxSize = Math.max(c.maxSize, bb[b + 2] - bb[b], bb[b + 3] - bb[b + 1]);
                this._widenCentre(c, s);
                c.dirty = c.dotsDirty = true;
            }
            touched.add(c);
        }
        return touched;
    }

    /** Chunks whose bounds intersect the box (inclusive), with a margin. */
    query(minX: number, minY: number, maxX: number, maxY: number, out: Chunk[] = []): Chunk[] {
        out.length = 0;
        for (const c of this._chunks) {
            if (c.count === 0) continue;
            if (c.maxX < minX || c.minX > maxX || c.maxY < minY || c.minY > maxY) continue;
            out.push(c);
        }
        return out;
    }
}
