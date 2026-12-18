/**
 * Column store of annotations.
 *
 * One slot per annotation, struct-of-arrays. A million polygons cost their
 * coordinates (one shared Float32Array pool) plus ~60 bytes of columns — no
 * per-annotation JS object exists unless the annotation carries rare data
 * (comments, meta, a persisted id, text), which lives in a sparse side map.
 *
 * Slots are never reused: the GPU addresses features by slot, and a chunk whose
 * geometry has not been rebuilt yet may still reference a removed slot. Reuse
 * would paint stale geometry with a newcomer's style. `clear()` resets.
 *
 * Coordinates are image pixels. Float32 keeps ~0.01 px precision at 100k px.
 */
import type {AnnotationComment, Bounds, CommentAuthor, MetaEntry, ShapeCode} from "./types";
import {Flag, PERSISTENT_FLAGS, Shape} from "./types";

export interface SlotExtra {
    uid?: string | number;
    author?: CommentAuthor;
    created?: number;
    comments?: AnnotationComment[];
    meta?: Record<string, MetaEntry>;
    label?: string | number;
    sessionID?: string | number;
    text?: string;
    foreign?: {kind: string; params?: Record<string, number | string>};
    props?: Record<string, unknown>;
    carry?: Record<string, unknown>;
    /** Acts as a region of interest (see `roi.ts`). */
    roi?: true;
}

/** Geometry as the store takes it. */
export interface StoreGeometry {
    type: ShapeCode;
    rings: ArrayLike<number>[];
    /** Up to 6 numbers in the kind's `paramLayout` order. Text keeps its string in the extras. */
    params?: ArrayLike<number>;
}

/**
 * Where runtime annotation ids come from. One space per page: ids are unique
 * across viewers, so a per-item destination, the outbox that coalesces by id,
 * and anything keying a map by id never confuse two viewers' annotations.
 */
export interface IdSpace { next: number; }
export const PAGE_IDS: IdSpace = {next: 1};

export type StoreEvent = "added" | "removed" | "updated" | "flags" | "cleared" | "meta";
type Listener = (slots: number[]) => void;

const PARAMS = 6;

/** `zMin`/`zMax` sentinel: the annotation is on every focal plane. */
export const Z_ALL = 0xFFFF;
/** Highest plane index a range may name (one below the sentinel). */
export const Z_MAX_PLANE = Z_ALL - 1;

function grow<T extends {length: number; set(a: ArrayLike<number>): void}>(
    arr: T, n: number, Ctor: new (n: number) => T): T {
    const out = new Ctor(n);
    out.set(arr as any);
    return out;
}

export class AnnotationStore {
    capacity = 0;
    /** High-water mark: slots [0, used) have been handed out. */
    used = 0;
    /** Live (not removed) annotations. */
    live = 0;
    /** Bumped on every mutation; consumers cache against it. */
    revision = 0;

    rid = new Uint32Array(0);
    type = new Uint8Array(0);
    preset = new Uint16Array(0);
    layer = new Uint8Array(0);
    flags = new Uint8Array(0);
    /** Group index per slot (0 = none), see `GroupRegistry`. */
    group = new Uint16Array(0);
    /** First / last focal plane per slot; both {@link Z_ALL} = every plane. */
    zMin = new Uint16Array(0);
    zMax = new Uint16Array(0);
    bbox = new Float32Array(0);
    params = new Float32Array(0);
    goff = new Uint32Array(0);
    glen = new Uint32Array(0);

    pool = new Float32Array(1 << 16);
    poolUsed = 0;
    private _poolGarbage = 0;

    readonly extras = new Map<number, SlotExtra>();
    private readonly _idToSlot = new Map<number, number>();
    /** Persisted id (as string) → slot. A uid shared by two annotations points at the newer one. */
    private readonly _uidToSlot = new Map<string, number>();
    /**
     * Explicit order keys, only for annotations that were moved. An annotation
     * without one is ordered by its slot (insertion order), so keys live in slot
     * space: "between slots 4 and 5" is 4.5. Sparse — moving a few annotations
     * among millions costs a few map entries.
     */
    private readonly _order = new Map<number, number>();
    private _orderMin = 0;
    private _orderMax = 0;
    /** Bumped when an order key changes (the store `revision` is not: nothing else about the data did). */
    orderRevision = 0;
    private _sortedOrder: {rev: number; list: {key: number; slot: number}[]} | null = null;
    /** Shared by every viewer's store: an id names one annotation on the page (as the fabric module's did). */
    private readonly _ids: IdSpace;
    private _batchDepth = 0;
    private _pending = new Map<StoreEvent, number[]>();
    private _listeners = new Map<StoreEvent, Set<Listener>>();

    constructor(initialCapacity = 1024, ids: IdSpace = PAGE_IDS) {
        this._ids = ids;
        this.ensureCapacity(initialCapacity);
    }

    // ------------------------------------------------------------ events

    on(ev: StoreEvent, fn: Listener): () => void {
        let set = this._listeners.get(ev);
        if (!set) this._listeners.set(ev, set = new Set());
        set.add(fn);
        return () => set!.delete(fn);
    }

    private _emit(ev: StoreEvent, slots: number[]) {
        this.revision++;
        if (this._batchDepth > 0) {
            const list = this._pending.get(ev);
            if (list) { for (const s of slots) list.push(s); } else this._pending.set(ev, slots.slice());
            return;
        }
        const set = this._listeners.get(ev);
        if (set) for (const fn of Array.from(set)) fn(slots);
    }

    /** Coalesce events of many mutations into one emission per event type. */
    batch<T>(fn: () => T): T {
        this._batchDepth++;
        try {
            return fn();
        } finally {
            if (--this._batchDepth === 0) {
                const pending = this._pending;
                this._pending = new Map();
                // "cleared" first, so listeners rebuild before handling additions.
                const order: StoreEvent[] = ["cleared", "removed", "added", "updated", "flags", "meta"];
                for (const ev of order) {
                    const slots = pending.get(ev);
                    if (!slots) continue;
                    const set = this._listeners.get(ev);
                    if (set) for (const l of Array.from(set)) l(slots);
                }
            }
        }
    }

    // ------------------------------------------------------------ capacity

    ensureCapacity(n: number) {
        if (n <= this.capacity) return;
        const cap = Math.max(n, Math.ceil(this.capacity * 1.5), 1024);
        this.rid = grow(this.rid, cap, Uint32Array);
        this.type = grow(this.type, cap, Uint8Array);
        this.preset = grow(this.preset, cap, Uint16Array);
        this.layer = grow(this.layer, cap, Uint8Array);
        this.flags = grow(this.flags, cap, Uint8Array);
        this.group = grow(this.group, cap, Uint16Array);
        const prev = this.zMin.length;
        this.zMin = grow(this.zMin, cap, Uint16Array);
        this.zMax = grow(this.zMax, cap, Uint16Array);
        this.zMin.fill(Z_ALL, prev);
        this.zMax.fill(Z_ALL, prev);
        this.bbox = grow(this.bbox, cap * 4, Float32Array);
        this.params = grow(this.params, cap * PARAMS, Float32Array);
        this.goff = grow(this.goff, cap, Uint32Array);
        this.glen = grow(this.glen, cap, Uint32Array);
        this.capacity = cap;
    }

    private _reservePool(n: number): number {
        if (this.poolUsed + n > this.pool.length) {
            let size = this.pool.length;
            while (this.poolUsed + n > size) size = Math.ceil(size * 1.6);
            const next = new Float32Array(size);
            next.set(this.pool.subarray(0, this.poolUsed));
            this.pool = next;
        }
        const at = this.poolUsed;
        this.poolUsed += n;
        return at;
    }

    /** Rewrite the pool without the blocks of removed/updated annotations. */
    compactPool() {
        const next = new Float32Array(Math.max(1 << 16, Math.ceil((this.poolUsed - this._poolGarbage) * 1.25)));
        let at = 0;
        for (let s = 0; s < this.used; s++) {
            if (!this.type[s]) continue;
            const off = this.goff[s], len = this.glen[s];
            next.set(this.pool.subarray(off, off + len), at);
            this.goff[s] = at;
            at += len;
        }
        this.pool = next;
        this.poolUsed = at;
        this._poolGarbage = 0;
    }

    private _maybeCompact() {
        if (this._poolGarbage > (1 << 20) && this._poolGarbage > this.poolUsed / 2) this.compactPool();
    }

    // ------------------------------------------------------------ geometry

    private _writeGeometry(slot: number, g: StoreGeometry) {
        const rings = g.rings;
        let floats = 1 + rings.length;
        for (const r of rings) floats += r.length - (r.length & 1);
        const at = this._reservePool(floats);
        const pool = this.pool;
        pool[at] = rings.length;
        let w = at + 1 + rings.length;
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (let i = 0; i < rings.length; i++) {
            const r = rings[i];
            const n = r.length >> 1;
            pool[at + 1 + i] = n;
            for (let k = 0; k < n * 2; k += 2) {
                const x = r[k], y = r[k + 1];
                pool[w++] = x;
                pool[w++] = y;
                if (x < minX) minX = x;
                if (y < minY) minY = y;
                if (x > maxX) maxX = x;
                if (y > maxY) maxY = y;
            }
        }
        this.goff[slot] = at;
        this.glen[slot] = floats;
        const b = slot * 4;
        if (minX === Infinity) { minX = minY = maxX = maxY = 0; }
        this.bbox[b] = minX;
        this.bbox[b + 1] = minY;
        this.bbox[b + 2] = maxX;
        this.bbox[b + 3] = maxY;
        const p = slot * PARAMS;
        this.params.fill(0, p, p + PARAMS);
        if (g.params) for (let i = 0; i < Math.min(PARAMS, g.params.length); i++) this.params[p + i] = g.params[i];
        this.type[slot] = g.type;
    }

    ringCount(slot: number): number {
        return this.pool[this.goff[slot]] | 0;
    }

    /** Zero-copy view of one ring. Valid until the next store mutation. */
    ringView(slot: number, ring: number): Float32Array {
        const off = this.goff[slot];
        const count = this.pool[off] | 0;
        let start = off + 1 + count;
        for (let i = 0; i < ring; i++) start += (this.pool[off + 1 + i] | 0) * 2;
        const n = this.pool[off + 1 + ring] | 0;
        return this.pool.subarray(start, start + n * 2);
    }

    /** Copied rings as plain arrays. */
    rings(slot: number): number[][] {
        const out: number[][] = [];
        const count = this.ringCount(slot);
        for (let i = 0; i < count; i++) out.push(Array.from(this.ringView(slot, i)));
        return out;
    }

    param(slot: number, i: number): number {
        return this.params[slot * PARAMS + i];
    }

    paramsOf(slot: number): number[] {
        const p = slot * PARAMS;
        return Array.from(this.params.subarray(p, p + PARAMS));
    }

    bounds(slot: number): Bounds {
        const b = slot * 4;
        return {minX: this.bbox[b], minY: this.bbox[b + 1], maxX: this.bbox[b + 2], maxY: this.bbox[b + 3]};
    }

    // ------------------------------------------------------------ mutation

    isLive(slot: number): boolean {
        return slot >= 0 && slot < this.used && this.type[slot] !== 0;
    }

    slotOf(id: number): number {
        const s = this._idToSlot.get(id);
        return s === undefined ? -1 : s;
    }

    idOf(slot: number): number {
        return this.rid[slot];
    }

    /**
     * An id nobody on the page holds yet: one the shared id space has never
     * handed out. A caller-chosen id is taken only then — an id below that may
     * name an annotation of another viewer.
     */
    isUnallocated(id: number): boolean {
        return Number.isInteger(id) && id >= this._ids.next;
    }

    /** Reserve a fresh runtime id (for records created before they are inserted). */
    allocateId(): number {
        return this._ids.next++;
    }

    /**
     * Add one annotation. `id` is honoured when free (history replays a removal
     * with the same id, so references held by the UI stay valid).
     */
    add(g: StoreGeometry, presetIdx: number, layerIdx: number, flags: number, extra?: SlotExtra, id?: number, groupIdx = 0): number {
        if (this.used >= this.capacity) this.ensureCapacity(this.used + 1);
        const slot = this.used++;
        let rid = id !== undefined && id > 0 && !this._idToSlot.has(id) ? id : this._ids.next;
        if (rid >= this._ids.next) this._ids.next = rid + 1;
        this.rid[slot] = rid;
        this._idToSlot.set(rid, slot);
        this._writeGeometry(slot, g);
        this.preset[slot] = presetIdx;
        this.layer[slot] = layerIdx;
        this.flags[slot] = flags & PERSISTENT_FLAGS;
        this.group[slot] = groupIdx;
        this.zMin[slot] = this.zMax[slot] = Z_ALL;
        if (extra && Object.keys(extra).length) {
            this.extras.set(slot, extra);
            if (extra.uid !== undefined) this._uidToSlot.set(String(extra.uid), slot);
        }
        this.live++;
        this._emit("added", [slot]);
        return slot;
    }

    /**
     * Add many single-ring annotations straight from typed arrays, with no
     * per-annotation record: the ingest for bulk sources (DICOM Microscopy Bulk
     * Simple Annotations, cell-segmentation output). One capacity grow, one pool
     * reservation and one `added` emission for the whole batch.
     *
     * `coords` is flat `x,y` (Float32 or Float64; the pool is Float32). `offsets`
     * holds the first VERTEX of each annotation, ascending; annotation `i` ends
     * where `i+1` starts (the last at the end of `coords`). Without `offsets`
     * every annotation is one vertex (points). An annotation with fewer than
     * `minVertices` vertices, more than `maxVertices`, or a non-finite coordinate
     * is skipped. Returns the slots written.
     */
    addColumns(type: ShapeCode, coords: ArrayLike<number>, offsets: ArrayLike<number> | null,
               presetIdx: number, layerIdx: number, flags: number, groupIdx = 0,
               minVertices = 1, maxVertices = Infinity, params?: (x: number, y: number) => ArrayLike<number> | undefined): number[] {
        const totalVerts = coords.length >> 1;
        const n = offsets ? offsets.length : totalVerts;
        if (!n) return [];
        this.ensureCapacity(this.used + n);
        // Upper bound: one count float + one length float per annotation, plus every coordinate.
        const at0 = this._reservePool(2 * n + totalVerts * 2);
        const pool = this.pool;
        let w = at0;
        const slots: number[] = [];
        const keepFlags = flags & PERSISTENT_FLAGS;
        for (let i = 0; i < n; i++) {
            const v0 = offsets ? offsets[i] : i;
            const v1 = offsets ? (i + 1 < n ? offsets[i + 1] : totalVerts) : i + 1;
            const len = v1 - v0;
            if (!(len >= minVertices && len <= maxVertices) || v0 < 0 || v1 > totalVerts) continue;
            let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, ok = true;
            for (let k = v0 * 2; k < v1 * 2; k += 2) {
                const x = coords[k], y = coords[k + 1];
                if (!Number.isFinite(x) || !Number.isFinite(y)) { ok = false; break; }
                if (x < minX) minX = x;
                if (y < minY) minY = y;
                if (x > maxX) maxX = x;
                if (y > maxY) maxY = y;
            }
            if (!ok) continue;
            const slot = this.used++;
            const rid = this._ids.next++;
            this.rid[slot] = rid;
            this._idToSlot.set(rid, slot);
            pool[w] = 1;
            pool[w + 1] = len;
            for (let k = v0 * 2, o = w + 2; k < v1 * 2; k++, o++) pool[o] = coords[k];
            this.goff[slot] = w;
            this.glen[slot] = 2 + len * 2;
            w += 2 + len * 2;
            const b = slot * 4;
            this.bbox[b] = minX;
            this.bbox[b + 1] = minY;
            this.bbox[b + 2] = maxX;
            this.bbox[b + 3] = maxY;
            const p = slot * PARAMS;
            this.params.fill(0, p, p + PARAMS);
            const extra = params?.(coords[v0 * 2], coords[v0 * 2 + 1]);
            if (extra) for (let k = 0; k < Math.min(PARAMS, extra.length); k++) this.params[p + k] = extra[k];
            this.type[slot] = type;
            this.preset[slot] = presetIdx;
            this.layer[slot] = layerIdx;
            this.flags[slot] = keepFlags;
            this.group[slot] = groupIdx;
            this.zMin[slot] = this.zMax[slot] = Z_ALL;
            this.live++;
            slots.push(slot);
        }
        // Give back what skipped annotations did not use.
        this.poolUsed = w;
        if (slots.length) this._emit("added", slots);
        return slots;
    }

    remove(slot: number): boolean {
        if (!this.isLive(slot)) return false;
        this._poolGarbage += this.glen[slot];
        this.type[slot] = 0;
        this._idToSlot.delete(this.rid[slot]);
        this._dropUid(slot);
        this.extras.delete(slot);
        if (this._order.delete(slot)) this.orderRevision++;
        this.live--;
        this._emit("removed", [slot]);
        this._maybeCompact();
        return true;
    }

    setGeometry(slot: number, g: StoreGeometry) {
        if (!this.isLive(slot)) return;
        this._poolGarbage += this.glen[slot];
        this._writeGeometry(slot, g);
        this._emit("updated", [slot]);
        this._maybeCompact();
    }

    setPreset(slot: number, presetIdx: number) {
        if (!this.isLive(slot) || this.preset[slot] === presetIdx) return;
        this.preset[slot] = presetIdx;
        this._emit("flags", [slot]);
    }

    setLayer(slot: number, layerIdx: number) {
        if (!this.isLive(slot) || this.layer[slot] === layerIdx) return;
        this.layer[slot] = layerIdx;
        this._emit("updated", [slot]);
    }

    setGroup(slot: number, groupIdx: number) {
        if (!this.isLive(slot) || this.group[slot] === groupIdx) return;
        this.group[slot] = groupIdx;
        this._emit("flags", [slot]);
    }

    /** Focal-plane range of a slot, or null for every plane. */
    zRange(slot: number): [number, number] | null {
        const a = this.zMin[slot];
        return a === Z_ALL ? null : [a, this.zMax[slot]];
    }

    /** Pin a slot to planes `[min, max]`; `null` = every plane. */
    setZ(slot: number, range: readonly [number, number] | null | undefined) {
        if (!this.isLive(slot)) return;
        const a = range ? range[0] : Z_ALL, b = range ? range[1] : Z_ALL;
        if (this.zMin[slot] === a && this.zMax[slot] === b) return;
        this.zMin[slot] = a;
        this.zMax[slot] = b;
        this._emit("flags", [slot]);
    }

    private _dropUid(slot: number) {
        const uid = this.extras.get(slot)?.uid;
        if (uid !== undefined && this._uidToSlot.get(String(uid)) === slot) this._uidToSlot.delete(String(uid));
    }

    /** Slot of the annotation with this persisted id, or -1. */
    slotOfUid(uid: string | number): number {
        const s = this._uidToSlot.get(String(uid));
        return s !== undefined && this.isLive(s) ? s : -1;
    }

    /** Effective order key: the explicit one, else the slot itself. Larger draws on top. */
    orderOf(slot: number): number {
        return this._order.get(slot) ?? slot;
    }

    /** The explicit order key of a moved annotation, or undefined. */
    explicitOrder(slot: number): number | undefined {
        return this._order.get(slot);
    }

    /** Set (or with `undefined` drop) an explicit order key; does not emit (the caller re-tessellates). */
    setOrder(slot: number, order: number | undefined) {
        if (order === undefined || !Number.isFinite(order)) {
            if (!this._order.delete(slot)) return;
        } else {
            if (this._order.get(slot) === order) return;
            this._order.set(slot, order);
            if (order > this._orderMax) this._orderMax = order;
            if (order < this._orderMin) this._orderMin = order;
        }
        this.orderRevision++;
    }

    get hasOrder(): boolean {
        return this._order.size > 0;
    }

    /** A key above every annotation there is now. */
    frontKey(): number {
        return Math.max(this._orderMax, this.used) + 1;
    }

    /** A key below every annotation there is now. */
    backKey(): number {
        return Math.min(this._orderMin, 0) - 1;
    }

    private _explicitSorted(): {key: number; slot: number}[] {
        const c = this._sortedOrder;
        if (c && c.rev === this.orderRevision) return c.list;
        const list = Array.from(this._order, ([slot, key]) => ({key, slot}))
            .sort((a, b) => a.key - b.key || a.slot - b.slot);
        this._sortedOrder = {rev: this.orderRevision, list};
        return list;
    }

    /**
     * Live slots bottom to top. Costs one pass over the slots plus a sort of the
     * few that carry an explicit key — never a sort of everything.
     */
    *slotsOrdered(): IterableIterator<number> {
        if (!this._order.size) { yield* this.slots(); return; }
        const ex = this._explicitSorted();
        const order = this._order, type = this.type;
        let i = 0;
        for (let s = 0; s < this.used; s++) {
            while (i < ex.length && (ex[i].key < s || (ex[i].key === s && ex[i].slot < s))) yield ex[i++].slot;
            if (type[s] && !order.has(s)) yield s;
        }
        while (i < ex.length) yield ex[i++].slot;
    }

    setFlag(slot: number, bit: number, on: boolean) {
        if (!this.isLive(slot) || !(bit & PERSISTENT_FLAGS)) return;
        const prev = this.flags[slot];
        const next = on ? prev | bit : prev & ~bit;
        if (next === prev) return;
        this.flags[slot] = next;
        this._emit("flags", [slot]);
    }

    extra(slot: number): SlotExtra | undefined {
        return this.extras.get(slot);
    }

    /** Merge rare fields; `undefined` values delete the field. */
    patchExtra(slot: number, patch: Partial<SlotExtra>) {
        if (!this.isLive(slot)) return;
        const cur = {...(this.extras.get(slot) || {})} as any;
        if ("uid" in patch && patch.uid !== cur.uid) this._dropUid(slot);
        for (const [k, v] of Object.entries(patch)) {
            if (v === undefined) delete cur[k]; else cur[k] = v;
        }
        if (Object.keys(cur).length) this.extras.set(slot, cur); else this.extras.delete(slot);
        if (cur.uid !== undefined) this._uidToSlot.set(String(cur.uid), slot);
        this._emit("meta", [slot]);
    }

    clear() {
        this.used = 0;
        this.live = 0;
        this.poolUsed = 0;
        this._poolGarbage = 0;
        this.extras.clear();
        this._idToSlot.clear();
        this._uidToSlot.clear();
        this._order.clear();
        this._orderMin = this._orderMax = 0;
        this.orderRevision++;
        this.type.fill(0);
        this._emit("cleared", []);
    }

    /** Live slots, in insertion order. */
    *slots(): IterableIterator<number> {
        for (let s = 0; s < this.used; s++) if (this.type[s]) yield s;
    }

    isLocked(slot: number): boolean {
        return (this.flags[slot] & (Flag.LOCKED | Flag.READ_ONLY)) !== 0;
    }
}
