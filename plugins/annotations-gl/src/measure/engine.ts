import type {GLLayer} from "../env";
import {areaRatio, composition, geometryVersion, nearestDistance} from "./geometry";
import type {AreaRatio, CompositionRow, Outline} from "./geometry";
import {connectedComponents, filterBySize, histogram, mean, median, otsuThreshold, percentPositive, projectChannel} from "./stats";
import type {Channel} from "./stats";

export type Source = "rendered" | "background-raw";

export interface SamplingConfig {
    /** What is sampled: the slide as the user sees it, or the slide image alone. */
    source: Source;
    channel: Channel;
    /** Cut for "% positive" and objects; `auto` picks one per annotation (Otsu). */
    threshold: number | "auto";
    /** Resolution to sample at, µm per pixel (ignored on an uncalibrated slide). */
    targetMpp: number;
    /** Objects smaller / larger than this many sampled pixels are not counted. */
    minSize?: number;
    maxSize?: number;
}

export interface ComponentResult {
    count: number;
    meanAreaUm2: number;
    medianAreaUm2: number;
    densityPerMm2: number;
    regionMm2: number;
}

/** Pixel statistics of one annotation under one (source, channel), as cached. */
export interface PixelStats {
    source: Source;
    channel: Channel;
    mean?: number;
    median?: number;
    percentPositive?: number;
    pixelCount?: number;
    threshold?: number;
    thresholdAuto?: boolean;
    histogram?: {bins: Uint32Array; lo: number; hi: number};
    components?: ComponentResult;
    /** Share of the shape's pixels that held data (1 = all of it lay on the slide). */
    coverage?: number;
    /** The settings these numbers were measured with (`configKey`). */
    configKey: string;
    geomVersion: number;
    computedAt: number;
}

export interface Geometric {
    areaPx: number;
    lengthPx: number;
    /** A closed shape: its length is a perimeter. */
    isClosed: boolean;
    areaUm2: number;
    areaMm2: number;
    lengthUm: number;
    areaLabel: string | null;
    lengthLabel: string | null;
}

export type Scope = {kind: "selection"} | {kind: "visible"} | {kind: "all"} | {kind: "preset"; presetId: string} | {kind: "list"; ids: number[]};

/** Why an annotation could not be sampled; maps onto a `measure.reason.*` text. */
export type SkipReason = "empty-bbox" | "too-small" | "unsupported-shape" | "no-coverage" | "not-fully-loaded" | "render-stalled"
    | "render-failed" | "no-image" | "aborted";

export interface EngineDeps {
    /** Rasterize an outline into a `w`×`h` grid over `bbox` (1 = inside). Null when it cannot be drawn. */
    rasterize(rings: number[][], bbox: {x: number; y: number; width: number; height: number}, w: number, h: number): Uint8Array | null;
    /** Called when cached statistics changed, so open views repaint. */
    onUpdated?(): void;
}

const MAX_PIXELS = 8 * 1024 * 1024;
const MIN_USEFUL_SIDE = 16;
const COVERAGE_ALPHA = 8;
/** Annotations with cached pixel statistics kept per viewer; the oldest go first. */
const CACHE_LIMIT = 20_000;
/** A run over more annotations than this is refused: every one is an off-screen render. */
export const RUN_LIMIT = 5_000;

export const slotKey = (cfg: Pick<SamplingConfig, "source" | "channel">) => `${cfg.source}:${cfg.channel}`;
/** Everything besides source and channel that changes the numbers. */
export const configKey = (cfg: Partial<SamplingConfig>) => `${cfg.threshold ?? "auto"}|${cfg.targetMpp ?? ""}|${cfg.minSize ?? 0}|${cfg.maxSize ?? 0}`;
const CHANNELS: readonly string[] = ["V", "L", "R", "G", "B", "A"];

/** µm per image pixel of a viewer's slide, or undefined when it is not calibrated. */
export function micronsPerPixel(viewer: any): number | undefined {
    const sb = viewer?.scalebar;
    if (!sb) return undefined;
    if (typeof sb.lengthMetric === "function" && sb.lengthMetric() === "px") return undefined;
    if (typeof sb.micronsPerPixel === "function") {
        const mpp = sb.micronsPerPixel();
        if (typeof mpp === "number" && mpp > 0) return mpp;
    }
    return typeof sb.pixelsPerMeter === "number" && sb.pixelsPerMeter > 0 ? 1e6 / sb.pixelsPerMeter : undefined;
}

/**
 * Measurements of annotations: exact geometry (always current) and pixel
 * statistics sampled off-screen on request (cached until the shape changes).
 */
export class MeasurementEngine {
    lastConfig: SamplingConfig = {source: "rendered", channel: "V", threshold: "auto", targetMpp: 1};
    private readonly _cache = new WeakMap<object, Map<number, Record<string, PixelStats>>>();
    private _run: AbortController | null = null;

    constructor(private readonly deps: EngineDeps) {}

    // ------------------------------------------------------------ geometry

    /** What a comparison needs of an annotation, or null when it is gone. */
    outlineOf(layer: GLLayer, id: number): Outline | null {
        const row = layer.rowOf(id);
        const rings = row ? layer.ringsOf(id) : null;
        if (!row || !rings) return null;
        const area = layer.metrics(id)?.areaPx;
        return {id, presetId: row.presetId, rings, areaPx: typeof area === "number" && Number.isFinite(area) ? area : NaN};
    }

    outlinesOf(layer: GLLayer, ids: Iterable<number>): Outline[] {
        const out: Outline[] = [];
        for (const id of ids) {
            const o = this.outlineOf(layer, id);
            if (o) out.push(o);
        }
        return out;
    }

    geometric(layer: GLLayer, id: number): Geometric {
        const m = layer.metrics(id) ?? {};
        const areaPx = m.areaPx ?? NaN, lengthPx = m.perimeterPx ?? m.lengthPx ?? NaN;
        const mpp = micronsPerPixel(layer.viewer);
        const sb = layer.viewer?.scalebar;
        const closed = areaPx > 0;
        return {
            areaPx, lengthPx, isClosed: closed,
            areaUm2: mpp ? areaPx * mpp * mpp : NaN,
            areaMm2: mpp ? (areaPx * mpp * mpp) / 1e6 : NaN,
            lengthUm: mpp ? lengthPx * mpp : NaN,
            areaLabel: closed ? this.formatArea(layer.viewer, areaPx) : null,
            lengthLabel: Number.isFinite(lengthPx) ? (typeof sb?.imageLengthToGivenUnits === "function"
                ? String(sb.imageLengthToGivenUnits(lengthPx)) : `${Math.round(lengthPx)} px`) : null,
        };
    }

    formatArea(viewer: any, px2: number): string {
        const sb = viewer?.scalebar;
        return typeof sb?.imageAreaToGivenUnits === "function" ? String(sb.imageAreaToGivenUnits(px2)) : `${Math.round(px2)} px²`;
    }

    formatLength(viewer: any, px: number): string {
        const sb = viewer?.scalebar;
        return typeof sb?.imageLengthToGivenUnits === "function" ? String(sb.imageLengthToGivenUnits(px)) : `${Math.round(px)} px`;
    }

    areaRatio(layer: GLLayer, numerators: number[], denominators: number[]): AreaRatio {
        return areaRatio(this.outlinesOf(layer, numerators), this.outlinesOf(layer, denominators));
    }

    composition(layer: GLLayer, parent: number, candidates: Iterable<number>): {parentAreaPx: number; rows: (CompositionRow & {areaLabel: string})[]} | null {
        const subject = this.outlineOf(layer, parent);
        const res = subject ? composition(subject, this.outlinesOf(layer, candidates)) : null;
        if (!res) return null;
        return {parentAreaPx: res.parentAreaPx, rows: res.rows.map(r => ({...r, areaLabel: this.formatArea(layer.viewer, r.areaPx)}))};
    }

    nearestDistance(layer: GLLayer, from: number[], targets: Iterable<number>): {distancePx: number; distanceLabel: string; fromId: number; targetId: number} | null {
        const res = nearestDistance(this.outlinesOf(layer, from), this.outlinesOf(layer, targets));
        return res ? {distancePx: res.distancePx, distanceLabel: this.formatLength(layer.viewer, res.distancePx), fromId: res.from.id, targetId: res.target.id} : null;
    }

    // ------------------------------------------------------------ pixel sampling

    /** Resolve a configuration against the remembered one; `persist: false` leaves the remembered one alone. */
    mergeConfig(opts: Partial<SamplingConfig> = {}, persist = true): SamplingConfig {
        const cfg: SamplingConfig = {
            source: opts.source === "background-raw" || opts.source === "rendered" ? opts.source : this.lastConfig.source,
            channel: CHANNELS.includes(opts.channel as string) ? opts.channel! : this.lastConfig.channel,
            threshold: opts.threshold === "auto" || Number.isFinite(opts.threshold) ? opts.threshold! : this.lastConfig.threshold,
            targetMpp: Number.isFinite(opts.targetMpp) && opts.targetMpp! > 0 ? opts.targetMpp! : this.lastConfig.targetMpp,
            minSize: opts.minSize,
            maxSize: opts.maxSize,
        };
        if (persist) this.lastConfig = {...this.lastConfig, ...cfg};
        return cfg;
    }

    /** The pixels inside an annotation, sampled off-screen, with the mask that says which ones they are. */
    async sample(layer: GLLayer, id: number, cfg: SamplingConfig, signal?: AbortSignal):
        Promise<{reason: SkipReason} | {reason?: undefined; width: number; height: number; downscale: number; mask: Uint8Array; covered: number; inShape: number; intensities: Float32Array}> {
        const b = layer.bbox(id), rings = layer.ringsOf(id);
        if (!b || !rings) return {reason: "unsupported-shape"};
        const bbox = {x: b.minX, y: b.minY, width: b.maxX - b.minX, height: b.maxY - b.minY};
        if (!(bbox.width > 0) || !(bbox.height > 0)) return {reason: "empty-bbox"};
        // A path encloses nothing: filling it would measure a region nobody drew.
        if (!((layer.metrics(id)?.areaPx ?? NaN) > 0)) return {reason: "unsupported-shape"};
        const mpp = micronsPerPixel(layer.viewer);
        const downscale = mpp && cfg.targetMpp > 0 ? Math.max(1, cfg.targetMpp / mpp) : 1;
        let w = Math.max(1, Math.round(bbox.width / downscale)), h = Math.max(1, Math.round(bbox.height / downscale));
        if (w * h > MAX_PIXELS) {
            const s = Math.sqrt((w * h) / MAX_PIXELS);
            w = Math.max(1, Math.round(w / s));
            h = Math.max(1, Math.round(h / s));
        }
        if (Math.max(w, h) < MIN_USEFUL_SIDE) return {reason: "too-small"};
        if (signal?.aborted) return {reason: "aborted"};
        let out: {width: number; height: number; data: ArrayLike<number>; isComplete?: boolean; stalled?: boolean};
        try {
            // `transparent`: on the opaque backdrop every pixel reads alpha 255 and
            // the coverage test below would count the backdrop as slide.
            out = await layer.readRegion({region: bbox, size: {width: w, height: h}, layers: cfg.source === "rendered" ? "active" : "background",
                transparent: true, maxPixels: MAX_PIXELS, onIncomplete: "allow", label: "annotation measurement"});
        } catch {
            return {reason: "render-failed"};
        }
        if (signal?.aborted) return {reason: "aborted"};
        if (out.isComplete === false) return {reason: out.stalled ? "render-stalled" : "not-fully-loaded"};
        const mask = this.deps.rasterize(rings, bbox, out.width, out.height);
        if (!mask) return {reason: "unsupported-shape"};
        let covered = 0, inShape = 0;
        // Only pixels that are both inside the shape and actually painted count.
        for (let i = 0, a = 3; i < mask.length; i++, a += 4) {
            if (!mask[i]) continue;
            inShape++;
            if (out.data[a] > COVERAGE_ALPHA) covered++; else mask[i] = 0;
        }
        if (!covered) return {reason: "no-coverage"};
        return {width: out.width, height: out.height, downscale: bbox.width / out.width, mask, covered, inShape,
            intensities: projectChannel(out.data, cfg.channel)};
    }

    private _threshold(cfg: SamplingConfig, values: Float32Array): number {
        if (typeof cfg.threshold === "number" && Number.isFinite(cfg.threshold)) return cfg.threshold;
        const otsu = otsuThreshold(values);
        return Number.isFinite(otsu) ? otsu : 128;
    }

    /**
     * Sample one annotation and cache what was found: mean, median, % positive
     * and — with `includeComponents` — the count and density of positive blobs.
     * One off-screen render serves both. Returns why nothing was measured, if so.
     */
    async computeFor(layer: GLLayer, id: number, opts: Partial<SamplingConfig> & {includeComponents?: boolean; signal?: AbortSignal; persistConfig?: boolean} = {}):
        Promise<{reason: SkipReason | null; stats: PixelStats | null}> {
        const cfg = this.mergeConfig(opts, opts.persistConfig !== false);
        const s = await this.sample(layer, id, cfg, opts.signal);
        if (s.reason) return {reason: s.reason, stats: null};
        const values = new Float32Array(s.covered);
        for (let i = 0, k = 0; i < s.mask.length; i++) if (s.mask[i]) values[k++] = s.intensities[i];
        const threshold = this._threshold(cfg, values);
        const stats: Partial<PixelStats> = {
            mean: mean(values), median: median(values), percentPositive: percentPositive(values, threshold), pixelCount: values.length,
            threshold, thresholdAuto: cfg.threshold === "auto", histogram: histogram(values, 64, [0, 255]),
            coverage: s.inShape > 0 ? s.covered / s.inShape : NaN,
        };
        if (opts.includeComponents) {
            const bin = new Uint8Array(s.mask.length);
            for (let i = 0; i < bin.length; i++) if (s.mask[i] && s.intensities[i] >= threshold) bin[i] = 1;
            const comp = filterBySize(connectedComponents(bin, s.width, s.height), cfg.minSize ?? 0, cfg.maxSize ?? 0);
            const mpp = micronsPerPixel(layer.viewer);
            const um2 = mpp ? (mpp * s.downscale) ** 2 : NaN;
            const regionMm2 = Number.isFinite(um2) ? (s.covered * um2) / 1e6 : NaN;
            stats.components = {
                count: comp.count,
                meanAreaUm2: comp.meanArea * um2,
                medianAreaUm2: comp.medianArea * um2,
                regionMm2,
                densityPerMm2: regionMm2 > 0 ? comp.count / regionMm2 : NaN,
            };
        }
        const stored = this._store(layer, id, cfg, stats);
        this.deps.onUpdated?.();
        return {reason: null, stats: stored};
    }

    /** One run is one slot: nothing of an earlier run (other settings, other objects) stays beside it. */
    private _store(layer: GLLayer, id: number, cfg: SamplingConfig, stats: Partial<PixelStats>): PixelStats {
        let byId = this._cache.get(layer);
        if (!byId) this._cache.set(layer, byId = new Map());
        const version = geometryVersion(layer.ringsOf(id) ?? []);
        const key = slotKey(cfg);
        const slots = byId.get(id) ?? {};
        const slot = slots[key] = {...stats, source: cfg.source, channel: cfg.channel, configKey: configKey(cfg), geomVersion: version, computedAt: Date.now()} as PixelStats;
        // Re-inserting keeps the map ordered by last use, which is what the bound evicts by.
        byId.delete(id);
        byId.set(id, slots);
        if (byId.size > CACHE_LIMIT) byId.delete(byId.keys().next().value as number);
        return slot;
    }

    /**
     * Cached pixel statistics of an annotation, or null when there are none for
     * its current shape. Given a whole configuration (one naming a threshold),
     * also null when they were measured with other settings; given only a
     * source and channel, whatever was measured last under them.
     */
    cached(layer: GLLayer, id: number, cfg: Pick<SamplingConfig, "source" | "channel"> & Partial<SamplingConfig> = this.lastConfig): PixelStats | null {
        const slot = this._cache.get(layer)?.get(id)?.[slotKey(cfg)];
        if (!slot) return null;
        if (cfg.threshold !== undefined && slot.configKey !== configKey(cfg)) return null;
        const rings = layer.ringsOf(id);
        return rings && slot.geomVersion === geometryVersion(rings) ? slot : null;
    }

    clear(layer: GLLayer, id?: number) {
        if (id === undefined) this._cache.delete(layer); else this._cache.get(layer)?.delete(id);
        this.deps.onUpdated?.();
    }

    // ------------------------------------------------------------ scopes and batch runs

    /** Image-space bounds of what a viewer shows, or null. */
    private _viewBounds(viewer: any): {minX: number; minY: number; maxX: number; maxY: number} | null {
        const image = viewer?.scalebar?.getReferencedTiledImage?.() || viewer?.world?.getItemAt?.(0);
        const b = viewer?.viewport?.getBounds?.();
        if (!image || !b) return null;
        // A rotated viewport's bounds are a rotated rectangle: x/y/width/height
        // alone describe another one. Its corners bound what is shown.
        const corners = typeof b.getTopLeft === "function"
            ? [b.getTopLeft(), b.getTopRight(), b.getBottomRight(), b.getBottomLeft()]
            : [{x: b.x, y: b.y}, {x: b.x + b.width, y: b.y + b.height}];
        const pts = corners.map((c: {x: number; y: number}) => image.viewportToImageCoordinates(c.x, c.y));
        const xs = pts.map((p: {x: number}) => p.x), ys = pts.map((p: {y: number}) => p.y);
        return {minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys)};
    }

    /** Ids a scope covers, at most `limit` of them; `total` says how many there are. */
    collect(layer: GLLayer, scope: Scope, limit = Infinity): {ids: number[]; total: number} {
        const cap = (ids: number[]) => ({ids: ids.slice(0, limit), total: ids.length});
        switch (scope.kind) {
            case "list": return cap(scope.ids.filter(id => layer.rowOf(id)));
            case "selection": return cap(layer.selectedIds());
            case "preset": return layer.find({presetId: scope.presetId, limit});
            case "visible": {
                const bounds = this._viewBounds(layer.viewer);
                return bounds ? layer.find({bounds, limit}) : layer.find({limit});
            }
            case "all": return layer.find({limit});
        }
    }

    get running(): boolean { return this._run !== null; }

    cancel() {
        this._run?.abort();
    }

    /**
     * Sample every annotation of a scope, one after the other. Refused past
     * `RUN_LIMIT` annotations and while another run is under way.
     */
    async run(layer: GLLayer, options: Partial<SamplingConfig> & {scope: Scope; includeComponents?: boolean; onProgress?(done: number, total: number): void}):
        Promise<{done: number; total: number; aborted: boolean; tooMany: boolean; skipped: Map<SkipReason, number>}> {
        const skipped = new Map<SkipReason, number>();
        const {ids, total} = this.collect(layer, options.scope, RUN_LIMIT + 1);
        if (this._run || total > RUN_LIMIT) return {done: 0, total, aborted: false, tooMany: total > RUN_LIMIT, skipped};
        const controller = this._run = new AbortController();
        let done = 0;
        try {
            for (const id of ids) {
                if (controller.signal.aborted) break;
                const res = await this.computeFor(layer, id, {...options, signal: controller.signal});
                if (res.reason && res.reason !== "aborted") skipped.set(res.reason, (skipped.get(res.reason) ?? 0) + 1);
                done++;
                options.onProgress?.(done, ids.length);
                // Let the page breathe between renders.
                if (done % 8 === 0) await new Promise(r => requestAnimationFrame(() => r(null)));
            }
        } finally {
            this._run = null;
        }
        return {done, total: ids.length, aborted: controller.signal.aborted, tooMany: false, skipped};
    }
}

/** Fill an outline (even-odd) into a grid with a 2D canvas. Null where no canvas exists. */
export function rasterizeRings(rings: number[][], bbox: {x: number; y: number; width: number; height: number}, w: number, h: number): Uint8Array | null {
    const canvas: any = typeof OffscreenCanvas === "function" ? new OffscreenCanvas(w, h)
        : typeof document !== "undefined" ? Object.assign(document.createElement("canvas"), {width: w, height: h}) : null;
    const ctx = canvas?.getContext("2d", {willReadFrequently: true});
    if (!ctx) return null;
    const sx = w / bbox.width, sy = h / bbox.height;
    ctx.fillStyle = "#fff";
    ctx.beginPath();
    let any = false;
    for (const ring of rings) {
        if (ring.length < 6) continue;
        any = true;
        ctx.moveTo((ring[0] - bbox.x) * sx, (ring[1] - bbox.y) * sy);
        for (let i = 2; i + 1 < ring.length; i += 2) ctx.lineTo((ring[i] - bbox.x) * sx, (ring[i + 1] - bbox.y) * sy);
        ctx.closePath();
    }
    if (!any) return null;
    ctx.fill("evenodd");
    const data = ctx.getImageData(0, 0, w, h).data;
    const mask = new Uint8Array(w * h);
    for (let i = 0, j = 3; i < mask.length; i++, j += 4) mask[i] = data[j] >= 128 ? 1 : 0;
    return mask;
}
