/**
 * Density handling at low zoom.
 *
 * Below `lodPx` an annotation draws as a dot of constant screen size, and a
 * marker always does. A constant size times a million members is a viewport of
 * solid colour, so past a paint-coverage threshold the dots are withheld:
 *
 *  - `cull`: shapes smaller than `cullPx` are not drawn (decided per feature in
 *    the dot shader) and chunks crowded with markers stop drawing markers;
 *  - `cluster`: a crowded region draws one count pill instead of its dots.
 *
 * The plan is derived from the chunk kd-tree alone — a few nodes per chunk, no
 * per-annotation work — so it is recomputed every frame. Regions are kd cells,
 * anchored to the image: pills do not move while the slide is panned.
 *
 * Pure: no DOM, no GL (unit tested).
 */
import type {Chunk, ChunkIndex, KdNode} from "./chunks";
import {pointPxAt} from "./marker-size";

export type DensityMode = "off" | "cull" | "cluster";

export const DENSITY_MODES: readonly DensityMode[] = ["off", "cull", "cluster"];

export function densityModeOf(value: unknown, fallback: DensityMode = "cluster"): DensityMode {
    return (DENSITY_MODES as readonly unknown[]).includes(value) ? value as DensityMode : fallback;
}

export interface DensitySettings {
    densityMode?: DensityMode;
    /** Estimated painted area ÷ region screen area above which dots are withheld. */
    densityCoverage?: number;
    /** A crowded region no wider than this (CSS px) becomes one pill. */
    clusterCellPx?: number;
    dotPx: number;
    pointPx: number;
    pointMinPx?: number;
    lodPx: number;
}

export interface DensityView {
    /** CSS px per image px. */
    scale: number;
    /** Image-space box in view; regions outside are not planned. */
    bounds: {minX: number; minY: number; maxX: number; maxY: number} | null;
}

/** What the dot pass withholds from a chunk. Selected, hovered and highlighted members always draw. */
export const Suppress = {NONE: 0, POINTS: 1, ALL: 2} as const;

export interface DensityPill {
    /** Image px. */
    x: number;
    y: number;
    count: number;
}

export interface DensityPlan {
    mode: DensityMode;
    suppressed: Map<Chunk, number>;
    pills: DensityPill[];
}

/** Fewer members than this are never withheld, however tightly they sit. */
export const MIN_CROWD = 20;

interface Agg {
    node: KdNode;
    lo: Agg | null;
    hi: Agg | null;
    count: number;
    points: number;
    /** Members drawn as level-of-detail dots at this zoom. */
    tiny: number;
    minX: number; minY: number; maxX: number; maxY: number;
}

/**
 * @param ensureStats fills `drawn` / `drawnPoints` / `medSize` of a chunk whose `drawn` is stale (< 0)
 */
export function planDensity(index: ChunkIndex, view: DensityView, s: DensitySettings,
                            ensureStats: (c: Chunk) => void): DensityPlan | null {
    const mode = densityModeOf(s.densityMode, "off");
    const root = index.root;
    const scale = view.scale;
    if (mode === "off" || !root || !view.bounds || !(scale > 0)) return null;
    const plan: DensityPlan = {mode, suppressed: new Map(), pills: []};
    const threshold = Math.max(0.01, s.densityCoverage ?? 0.35);
    const cellPx = Math.max(1, s.clusterCellPx ?? 96);
    const dotArea = Math.PI * s.dotPx * s.dotPx;
    const pointPx = pointPxAt(s, scale);
    const pointArea = Math.PI * pointPx * pointPx;
    const lodImg = s.lodPx / scale;
    // A region is as wide as its centres spread, plus the marks painted around them.
    const padOf = (a: Agg) => 2 * (a.points ? pointPx : s.dotPx);
    const vb = view.bounds;

    const aggregate = (node: KdNode): Agg | null => {
        if (node.leaf) {
            const c = node.chunk;
            if (!c.count) return null;
            if (c.drawn < 0) ensureStats(c);
            if (c.drawn <= 0) return null;
            return {
                node, lo: null, hi: null, count: c.drawn, points: c.drawnPoints,
                tiny: c.medSize < lodImg ? c.drawn - c.drawnPoints : 0,
                minX: c.cMinX, minY: c.cMinY, maxX: c.cMaxX, maxY: c.cMaxY,
            };
        }
        const lo = aggregate(node.lo), hi = aggregate(node.hi);
        if (!lo || !hi) return lo || hi;
        return {
            node, lo, hi, count: lo.count + hi.count, points: lo.points + hi.points, tiny: lo.tiny + hi.tiny,
            minX: Math.min(lo.minX, hi.minX), minY: Math.min(lo.minY, hi.minY),
            maxX: Math.max(lo.maxX, hi.maxX), maxY: Math.max(lo.maxY, hi.maxY),
        };
    };

    const inView = (a: Agg) => !(a.maxX < vb.minX || a.minX > vb.maxX || a.maxY < vb.minY || a.minY > vb.maxY);
    const sideW = (a: Agg) => (a.maxX - a.minX) * scale + padOf(a);
    const sideH = (a: Agg) => (a.maxY - a.minY) * scale + padOf(a);
    const crowded = (a: Agg, marks: number, painted: number) =>
        marks >= MIN_CROWD && painted / (sideW(a) * sideH(a)) >= threshold;

    const suppress = (a: Agg, what: number) => {
        if (a.node.leaf) plan.suppressed.set(a.node.chunk, what);
        else {
            if (a.lo) suppress(a.lo, what);
            if (a.hi) suppress(a.hi, what);
        }
    };

    const cull = (a: Agg) => {
        if (!inView(a)) return;
        if (!a.node.leaf) {
            if (a.lo) cull(a.lo);
            if (a.hi) cull(a.hi);
        } else if (crowded(a, a.points, a.points * pointArea)) {
            plan.suppressed.set(a.node.chunk, Suppress.POINTS);
        }
    };

    const cluster = (a: Agg) => {
        if (!inView(a)) return;
        const marks = a.tiny + a.points;
        const dense = crowded(a, marks, a.tiny * dotArea + a.points * pointArea);
        // A leaf cannot be divided further, so a crowded one is a pill whatever its width.
        if (dense && (a.node.leaf || Math.max(sideW(a), sideH(a)) - padOf(a) <= cellPx)) {
            suppress(a, Suppress.ALL);
            plan.pills.push({x: (a.minX + a.maxX) / 2, y: (a.minY + a.maxY) / 2, count: a.count});
            return;
        }
        if (a.lo) cluster(a.lo);
        if (a.hi) cluster(a.hi);
    };

    const top = aggregate(root);
    if (top) (mode === "cull" ? cull : cluster)(top);
    return plan;
}

/**
 * Whether the dot pass withholds this member, given what its chunk was planned
 * (`what`), its largest box dimension on screen (`sizePx`) and the thresholds —
 * the CPU twin of the rule in `DOT_VS`, used so picking agrees with the picture.
 */
export function isWithheld(mode: DensityMode, what: number, isPoint: boolean, sizePx: number,
                           lodPx: number, cullPx: number): boolean {
    if (mode === "off") return false;
    if (isPoint) return what >= Suppress.POINTS;
    if (sizePx >= lodPx) return false;
    return what >= Suppress.ALL || (mode === "cull" && sizePx < cullPx);
}
