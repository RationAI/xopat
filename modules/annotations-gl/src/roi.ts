/**
 * Regions of interest.
 *
 * An annotation is an ROI when its record says so (`roi: true`, persisted) or
 * when its class has the role `"roi"` (`meta.role`, see `presetIsRoi`). ROIs
 * are regions, not objects: they are never counted inside another ROI.
 *
 * Membership is "centroid inside" — what cell counting expects, each object
 * counted once even on the border. Areas are clipped: a member crossing the
 * border contributes only the part inside.
 *
 * `RoiIndex` keeps the set of ROI slots of one viewer layer, updated from store
 * events (a full rescan only when the store is cleared or a class changes its
 * role), and caches each ROI's outline as clipping paths.
 *
 * Pure: no DOM, no globals — unit-testable in Node.
 */
import type {AnnotationStore} from "./store";
import type {ChunkIndex} from "./chunks";
import type {PresetRegistry} from "./presets";
import {presetIsRoi} from "./presets";
import {KINDS} from "./kinds";
import {areaEvenOdd, boxInsideRing, pointInRingsEvenOdd, ringCentroid} from "./geometry";
import type {Ring} from "./geometry";
import {clipRings, intersectionAreaPx, normalizePaths, pathsAreaPx, unionPaths} from "./clip";
import type {Paths64} from "./clip";
import type {AnnotationRecord, Bounds} from "./types";
import {Shape} from "./types";
import type {Guard} from "./guards";
import {geometryOf} from "./records";

/** Per-class line of ROI statistics. */
export interface RoiClassStats {
    presetId: string;
    /** Annotations of the class whose centroid lies in the ROI. */
    count: number;
    /** Their area inside the ROI, image px² (0 for lines and points). */
    areaPx: number;
}

export interface RoiStats {
    roiId: number;
    /** Area of the ROI itself, image px². */
    areaPx: number;
    /** Annotations (not ROIs) whose centroid lies in the ROI. */
    total: number;
    /** Largest count first. */
    byPreset: RoiClassStats[];
}

/** ROI area, members and density in the slide's units (absent on an uncalibrated slide). */
export interface RoiStatsCalibrated extends RoiStats {
    areaUm2?: number;
    /** Members per mm². */
    densityPerMm2?: number;
    byPreset: (RoiClassStats & {areaUm2?: number; fraction: number})[];
}

interface Region {
    key: string;
    rings: number[][];
    /** Bounding box of each ring, same order. */
    ringBoxes: Bounds[];
    bbox: Bounds;
    paths: Paths64;
    z: [number, number] | null;
}

export type RoiListener = (added: number[], removed: number[]) => void;

const zOverlap = (a: [number, number] | null, b: [number, number] | null) =>
    !a || !b || (a[0] <= b[1] && b[0] <= a[1]);

const boxOf = (r: ArrayLike<number>): Bounds => {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i + 1 < r.length; i += 2) {
        const x = r[i], y = r[i + 1];
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
    }
    return {minX, minY, maxX, maxY};
};

const disjoint = (a: Bounds, minX: number, minY: number, maxX: number, maxY: number) =>
    a.maxX < minX || a.minX > maxX || a.maxY < minY || a.minY > maxY;

export class RoiIndex {
    /** ROI slot → runtime id (kept so a removal can still report the id). */
    private readonly _ids = new Map<number, number>();
    private _presetIdx = new Set<number>();
    private readonly _regions = new Map<number, Region>();
    private readonly _stats = new Map<number, {rev: string; stats: RoiStats}>();
    private _union: {key: string; paths: Paths64} | null = null;
    private readonly _listeners = new Set<RoiListener>();
    private readonly _offs: (() => void)[] = [];

    constructor(private store: AnnotationStore, private chunks: ChunkIndex, private presets: PresetRegistry) {
        this._presetIdx = this._roiPresets();
        const check = (slots: number[]) => this._check(slots);
        for (const ev of ["added", "updated", "flags", "meta"] as const) this._offs.push(store.on(ev, check));
        this._offs.push(store.on("removed", slots => this._dropSlots(slots)));
        this._offs.push(store.on("cleared", () => this.rebuild()));
        this._offs.push(presets.on(() => {
            const next = this._roiPresets();
            if (next.size === this._presetIdx.size && Array.from(next).every(i => this._presetIdx.has(i))) return;
            this._presetIdx = next;
            this.rebuild();
        }));
        this.rebuild();
    }

    destroy() {
        for (const off of this._offs.splice(0)) off();
        this._listeners.clear();
    }

    on(fn: RoiListener): () => void {
        this._listeners.add(fn);
        return () => this._listeners.delete(fn);
    }

    get size(): number {
        return this._ids.size;
    }

    has(slot: number): boolean {
        return this._ids.has(slot);
    }

    /** ROI slots, in slot order. */
    slots(): number[] {
        return Array.from(this._ids.keys()).sort((a, b) => a - b);
    }

    /** Is the slot an ROI by its record or its class (whether or not the index saw it yet). */
    isRoiSlot(slot: number): boolean {
        const st = this.store;
        return st.isLive(slot) && (st.extra(slot)?.roi === true || this._presetIdx.has(st.preset[slot]));
    }

    private _roiPresets(): Set<number> {
        const out = new Set<number>();
        for (const p of this.presets.all()) if (presetIsRoi(p)) out.add(p.index);
        return out;
    }

    private _emit(added: number[], removed: number[]) {
        if (!added.length && !removed.length) return;
        this._union = null;
        for (const fn of Array.from(this._listeners)) fn(added, removed);
    }

    private _check(slots: number[]) {
        const added: number[] = [], removed: number[] = [];
        for (const s of slots) {
            const want = this.isRoiSlot(s);
            const had = this._ids.has(s);
            if (want && !had) {
                const id = this.store.idOf(s);
                this._ids.set(s, id);
                added.push(id);
            } else if (!want && had) {
                removed.push(this._ids.get(s)!);
                this._ids.delete(s);
                this._regions.delete(s);
                this._stats.delete(s);
            } else if (had) {
                // Geometry or plane may have changed: the region is re-derived on next use.
                this._union = null;
            }
        }
        this._emit(added, removed);
    }

    private _dropSlots(slots: number[]) {
        const removed: number[] = [];
        for (const s of slots) {
            const id = this._ids.get(s);
            if (id === undefined) continue;
            removed.push(id);
            this._ids.delete(s);
            this._regions.delete(s);
            this._stats.delete(s);
        }
        this._emit([], removed);
    }

    /** Full rescan: after a clear, or when a class gained or lost the ROI role. */
    rebuild() {
        const st = this.store;
        const next = new Map<number, number>();
        for (const [s, ex] of st.extras) if (ex.roi === true && st.isLive(s)) next.set(s, st.idOf(s));
        if (this._presetIdx.size) {
            for (let s = 0; s < st.used; s++) {
                if (st.type[s] && this._presetIdx.has(st.preset[s]) && st.isLive(s)) next.set(s, st.idOf(s));
            }
        }
        const added: number[] = [], removed: number[] = [];
        for (const [s, id] of this._ids) if (next.get(s) !== id) { removed.push(id); this._regions.delete(s); this._stats.delete(s); }
        for (const [s, id] of next) if (this._ids.get(s) !== id) added.push(id);
        this._ids.clear();
        for (const [s, id] of next) this._ids.set(s, id);
        this._emit(added, removed);
    }

    // ------------------------------------------------------------ geometry

    private _key(s: number): string {
        const st = this.store;
        return `${st.goff[s]}:${st.glen[s]}:${st.type[s]}:${st.zMin[s]}:${st.zMax[s]}`;
    }

    /** The ROI's outline, cached until its geometry or plane changes. Null for an ROI that encloses no area. */
    region(slot: number): Region | null {
        const st = this.store;
        if (!st.isLive(slot)) return null;
        const key = this._key(slot);
        const cached = this._regions.get(slot);
        if (cached && cached.key === key) return cached;
        const kind = KINDS.get(st.type[slot]);
        // Only closed shapes enclose anything; an ROI flag on a line or a point is kept but counts nothing.
        const rings = kind?.base === "area" ? st.rings(slot).filter(r => r.length >= 6) : [];
        if (!rings.length) {
            this._regions.delete(slot);
            return null;
        }
        const ringBoxes = rings.map(boxOf);
        const bbox = ringBoxes.reduce((b, r) => ({
            minX: Math.min(b.minX, r.minX), minY: Math.min(b.minY, r.minY),
            maxX: Math.max(b.maxX, r.maxX), maxY: Math.max(b.maxY, r.maxY),
        }), {minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity});
        const region: Region = {key, rings, ringBoxes, bbox, paths: normalizePaths(rings), z: st.zRange(slot)};
        this._regions.set(slot, region);
        return region;
    }

    /**
     * Is a box wholly inside the region. Conservative: false may still be
     * inside (the caller then tests exactly), true always is — one ring holds
     * the box and no other ring (a hole, another outline) comes near it.
     */
    private _boxInside(R: Region, minX: number, minY: number, maxX: number, maxY: number): boolean {
        if (minX < R.bbox.minX || minY < R.bbox.minY || maxX > R.bbox.maxX || maxY > R.bbox.maxY) return false;
        let holder = -1;
        for (let i = 0; i < R.rings.length; i++) {
            if (holder < 0 && boxInsideRing(R.rings[i], minX, minY, maxX, maxY)) { holder = i; continue; }
            if (!disjoint(R.ringBoxes[i], minX, minY, maxX, maxY)) return false;
        }
        return holder >= 0;
    }

    /** The point an annotation is counted at: area centroid of its outline, else the middle of its box. */
    centroidOf(slot: number): {x: number; y: number} {
        const st = this.store;
        const kind = KINDS.get(st.type[slot]);
        if (kind?.base === "area" && st.ringCount(slot) > 0) {
            const r = st.ringView(slot, 0);
            if (r.length >= 6) return ringCentroid(r);
        }
        const b = slot * 4, bb = st.bbox;
        return {x: (bb[b] + bb[b + 2]) / 2, y: (bb[b + 1] + bb[b + 3]) / 2};
    }

    /** Is a point inside the ROI's outline (even-odd). */
    contains(roiSlot: number, x: number, y: number): boolean {
        const R = this.region(roiSlot);
        if (!R || x < R.bbox.minX || x > R.bbox.maxX || y < R.bbox.minY || y > R.bbox.maxY) return false;
        return pointInRingsEvenOdd(x, y, R.rings);
    }

    /** Slots (not ROIs) whose centroid lies in the ROI, on a plane the ROI is on. */
    members(roiSlot: number, limit = Infinity): number[] {
        const out: number[] = [];
        const R = this.region(roiSlot);
        if (!R) return out;
        const st = this.store;
        const {minX, minY, maxX, maxY} = R.bbox;
        for (const c of this.chunks.query(minX, minY, maxX, maxY)) {
            if (!c.count) continue;
            const whole = this._boxInside(R, c.minX, c.minY, c.maxX, c.maxY);
            for (let i = 0; i < c.count; i++) {
                const s = c.members[i];
                if (!st.type[s] || this._ids.has(s) || s === roiSlot) continue;
                if (R.z && !zOverlap(R.z, st.zRange(s))) continue;
                if (!whole) {
                    const p = this.centroidOf(s);
                    if (p.x < minX || p.x > maxX || p.y < minY || p.y > maxY || !pointInRingsEvenOdd(p.x, p.y, R.rings)) continue;
                }
                out.push(s);
                if (out.length >= limit) return out;
            }
        }
        return out;
    }

    /** ROI slots whose outline holds the annotation's centroid. */
    roisOf(slot: number): number[] {
        const st = this.store;
        if (!st.isLive(slot) || this._ids.has(slot)) return [];
        const p = this.centroidOf(slot);
        const z = st.zRange(slot);
        const out: number[] = [];
        for (const r of this._ids.keys()) {
            const R = this.region(r);
            if (R && zOverlap(R.z, z) && this.contains(r, p.x, p.y)) out.push(r);
        }
        return out.sort((a, b) => a - b);
    }

    /**
     * Counts and clipped areas per class. `rev` identifies the data the answer
     * is valid for (the layer passes its data revision): the same `rev` returns
     * the cached result.
     */
    stats(roiSlot: number, rev: string): RoiStats | null {
        const cached = this._stats.get(roiSlot);
        if (cached && cached.rev === rev) return cached.stats;
        const R = this.region(roiSlot);
        const id = this._ids.get(roiSlot) ?? this.store.idOf(roiSlot);
        if (!this.store.isLive(roiSlot)) return null;
        const stats: RoiStats = {roiId: id, areaPx: R ? pathsAreaPx(R.paths) : 0, total: 0, byPreset: []};
        if (R) {
            const st = this.store, bb = st.bbox;
            const by = new Map<number, RoiClassStats>();
            for (const s of this.members(roiSlot)) {
                const pi = st.preset[s];
                let line = by.get(pi);
                if (!line) by.set(pi, line = {presetId: this.presets.byIndex(pi)?.presetID ?? "", count: 0, areaPx: 0});
                line.count++;
                if (KINDS.get(st.type[s])?.base !== "area") continue;
                const n = st.ringCount(s);
                const rings: Ring[] = [];
                for (let k = 0; k < n; k++) rings.push(st.ringView(s, k));
                const b = s * 4;
                line.areaPx += this._boxInside(R, bb[b], bb[b + 1], bb[b + 2], bb[b + 3])
                    ? areaEvenOdd(rings)
                    : intersectionAreaPx(rings, R.paths);
            }
            stats.byPreset = Array.from(by.values()).sort((a, b) => b.count - a.count || b.areaPx - a.areaPx);
            for (const l of stats.byPreset) stats.total += l.count;
        }
        this._stats.set(roiSlot, {rev, stats});
        return stats;
    }

    /** Last computed statistics, whatever data they were computed for. */
    cachedStats(roiSlot: number): {rev: string; stats: RoiStats} | undefined {
        return this._stats.get(roiSlot);
    }

    // ------------------------------------------------------------ constraint

    /** Union of the ROIs on planes overlapping `z` (null = every ROI). Empty when there is none. */
    unionFor(z: [number, number] | null): Paths64 {
        const parts: Paths64[] = [];
        let key = z ? `${z[0]}-${z[1]}` : "*";
        const slots = this.slots();
        for (const s of slots) {
            const R = this.region(s);
            if (!R || !zOverlap(R.z, z)) continue;
            parts.push(R.paths);
            key += `|${s}:${R.key}`;
        }
        if (this._union?.key === key) return this._union.paths;
        const paths = parts.length === 1 ? parts[0] : unionPaths(parts);
        this._union = {key, paths};
        return paths;
    }

    /** Is a point inside any ROI on planes overlapping `z`. */
    insideAny(x: number, y: number, z: [number, number] | null): boolean {
        for (const s of this._ids.keys()) {
            const R = this.region(s);
            if (R && zOverlap(R.z, z) && this.contains(s, x, y)) return true;
        }
        return false;
    }

    /** Is any ROI with an area on planes overlapping `z`. */
    anyOn(z: [number, number] | null): boolean {
        for (const s of this._ids.keys()) {
            const R = this.region(s);
            if (R && zOverlap(R.z, z)) return true;
        }
        return false;
    }
}

/**
 * What "draw only inside ROIs" makes of a record: the record itself (wholly
 * inside, or no ROI on its plane to constrain to), a clipped copy, or null
 * (nothing of it is inside — refuse).
 *
 * Closed shapes are cut to the ROIs (a cut rectangle or ellipse becomes a
 * polygon, several pieces a multipolygon). Lines, points and text are not cut:
 * they must lie inside as they are.
 */
export function constrainToRois(rec: AnnotationRecord, index: RoiIndex): AnnotationRecord | null {
    const z = rec.zRange ?? null;
    if (!index.anyOn(z)) return rec;
    const kind = KINDS.get(rec.type);
    // Shapes given by parameters (a rectangle, an ellipse, a point) carry their outline only once derived.
    const g = kind ? geometryOf(rec) : null;
    if (!kind || !g) return rec;
    const rings = g.rings.map(r => Array.from(r));
    if (kind.base !== "area") {
        const pts: number[] = [];
        if (kind.base === "text" || kind.base === "marker") {
            const b = boxOf(rings.flat());
            if (Number.isFinite(b.minX)) pts.push((b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2);
            else if (rec.params && Number.isFinite((rec.params as any).x)) pts.push((rec.params as any).x, (rec.params as any).y);
        } else {
            for (const r of rings) for (const v of r) pts.push(v);
        }
        if (!pts.length) return rec;
        for (let i = 0; i + 1 < pts.length; i += 2) if (!index.insideAny(pts[i], pts[i + 1], z)) return null;
        return rec;
    }
    const region = index.unionFor(z);
    const original = areaEvenOdd(rings);
    const clipped = clipRings(rings, region);
    if (!clipped.length) return null;
    // Wholly inside (up to clipper's integer grid): keep the shape as drawn — a rectangle stays a rectangle.
    if (Math.abs(areaEvenOdd(clipped) - original) <= Math.max(1, original * 1e-4)) return rec;
    const {params: _drop, ...rest} = rec;
    return {...rest, type: clipped.length > 1 ? Shape.MULTIPOLYGON : Shape.POLYGON, rings: clipped};
}

/** Owner id of the module's own "draw only inside ROIs" guard. */
export const ROI_GUARD_OWNER = "annotations-gl.roi";

function sameShape(a: AnnotationRecord, b: AnnotationRecord): boolean {
    if (a.type !== b.type) return false;
    const ga = geometryOf(a), gb = geometryOf(b);
    if (!ga || !gb || ga.rings.length !== gb.rings.length) return false;
    for (let i = 0; i < ga.rings.length; i++) {
        const x = ga.rings[i], y = gb.rings[i];
        if (x.length !== y.length) return false;
        for (let k = 0; k < x.length; k++) if (x[k] !== y[k]) return false;
    }
    return true;
}

/**
 * The "draw only inside ROIs" guard (`roiConstraint: "clip"`). Only a new shape
 * or a new outline is constrained: a class or comment change leaves the shape
 * alone, and so does a change of an ROI itself.
 */
export function roiConstraintGuard(reason: () => string): Guard {
    return change => {
        const after = change.after;
        const layer = change.layer as {constrainToRois?(rec: AnnotationRecord): AnnotationRecord | null} | null;
        if (!after || typeof layer?.constrainToRois !== "function") return;
        if (change.before && sameShape(change.before, after)) return;
        const next = layer.constrainToRois(after);
        if (!next) return {reason: reason()};
        return next === after ? true : next;
    };
}
