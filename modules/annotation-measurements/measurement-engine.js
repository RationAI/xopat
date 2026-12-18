(function (global) {
    'use strict';

    const NS = global.AnnotationMeasurements = global.AnnotationMeasurements || {};

    // Output-pixel cap for a single raster sample. The engine picks a downscale
    // from a target µm/px; this only bounds pathological cases (whole-slide
    // annotations) so one sample never allocates an unbounded buffer.
    const DEFAULT_MAX_PIXELS = 8 * 1024 * 1024;
    const MIN_USEFUL_SIDE = 16;
    // Below this many pixels on the longer side a region is sampled finer than the
    // target resolution (down to native), so a small annotation still has enough
    // pixels for its statistics to mean something.
    const MIN_GOOD_SIDE = 64;
    const CHANNELS = ['V', 'L', 'R', 'G', 'B'];
    const BATCH_YIELD_EVERY = 8;
    // A rendered pixel counts as "covered" (real data) when its alpha exceeds
    // this. Filters out unpainted/transparent regions of the off-screen render.
    const COVERAGE_ALPHA = 8;
    // Default sampling resolution when the caller doesn't pin one: ~1 µm/px is a
    // good stain-analysis default (nuclei ~5-10 µm resolve well) and keeps most
    // annotations well under the pixel cap. Falls back to native when the slide
    // has no physical calibration.
    const DEFAULT_TARGET_MPP = 1.0;

    function asFinite(v) {
        return typeof v === 'number' && Number.isFinite(v) ? v : NaN;
    }

    // Geometry fingerprint used for cache invalidation. Unlike the previous
    // heuristic (a few props + last point only), this folds EVERY vertex plus
    // all transform-bearing props, so any edit that changes the shape changes
    // the key. Cheap: one pass, integer accumulator.
    function geometryVersion(object) {
        let acc = 2166136261 >>> 0; // FNV-ish seed
        const mix = (n) => { acc = (Math.imul(acc ^ (n | 0), 16777619)) >>> 0; };
        const props = ['left', 'top', 'width', 'height', 'scaleX', 'scaleY', 'angle', 'rx', 'ry', 'radius'];
        for (const k of props) {
            const v = object?.[k];
            if (typeof v === 'number') mix(Math.round(v * 1000));
        }
        const pts = object?.points;
        if (Array.isArray(pts)) {
            mix(pts.length);
            for (let i = 0; i < pts.length; i++) {
                mix(Math.round((pts[i].x || 0) * 100));
                mix(Math.round((pts[i].y || 0) * 100));
            }
        }
        // Multipolygon / group children carry nested geometry on `objects`.
        if (Array.isArray(object?.objects)) {
            mix(object.objects.length);
            for (const child of object.objects) mix(geometryVersion(child));
        }
        return acc;
    }

    // A measurement is identified by (source, channel) so the same annotation
    // can cache background-raw-L alongside rendered-G without collision.
    /**
     * The channel a config actually measures. One definition, because the three
     * call sites used to disagree: the projection fell back to 'L' while the
     * result was reported as 'V' and the cache slot keyed on 'L' again — so a
     * call without an explicit channel (scripting `measure()`) sampled luminance
     * and labelled it Value.
     */
    const DEFAULT_CHANNEL = 'V';
    function channelOf(cfg) {
        return cfg?.channel || DEFAULT_CHANNEL;
    }

    function slotKey(cfg) {
        const source = cfg?.source === 'rendered' ? 'rendered' : 'background-raw';
        return `${source}:${channelOf(cfg)}`;
    }

    /**
     * MeasurementEngine — the single compute entry point for measurements.
     *
     * All pixel-mode metrics go through {@link sampleAndMask}, which reads a
     * deterministic, viewport-independent region via the standalone sampler.
     * Geometric metrics (area, length, ratios, composition, distances) are pure
     * polygon math via NS.geometry. Every method takes an explicit `viewer` so
     * the engine is multi-viewport-correct (never reads window.VIEWER for
     * domain logic).
     */
    /**
     * Everything besides (source, channel) that a result depends on. Two runs
     * with different keys measured different things, so the older one must not
     * be shown as the answer to the newer question.
     */
    function configKey(cfg) {
        const threshold = Number.isFinite(cfg?.threshold) ? cfg.threshold : 'auto';
        const mpp = Number.isFinite(cfg?.targetMpp) ? cfg.targetMpp : DEFAULT_TARGET_MPP;
        return `${threshold}|${mpp}|${cfg?.minSize | 0}|${cfg?.maxSize | 0}`;
    }

    class MeasurementEngine {
        constructor({ annotations } = {}) {
            this.annotations = annotations || global.OSDAnnotations?.instance?.();
            this._activeController = null;
            /** @type {WeakMap<object, {at: number, value: number}>} */
            this._stamps = new WeakMap();
            /** Set by a `keepDebug` measurement; see {@link _captureDebug}. */
            this.lastDebug = null;
            this._notifyPending = false;
            this.lastConfig = {
                source: 'background-raw',
                channel: 'V',
                // 'auto' → Otsu per-annotation. A fixed number never fits
                // arbitrary stains/colormaps; auto separates signal from
                // background from each region's own histogram.
                threshold: 'auto',
                targetMpp: DEFAULT_TARGET_MPP,
            };
        }

        _annots() {
            return this.annotations || (this.annotations = global.OSDAnnotations?.instance?.());
        }

        /** Channel logger; absent in unit tests, hence every call is optional. */
        get log() {
            if (this._log === undefined) {
                this._log = typeof global.APPLICATION_CONTEXT?.log === 'function'
                    ? global.APPLICATION_CONTEXT.log('module.annotation-measurements') : null;
            }
            return this._log;
        }

        /**
         * Tell open surfaces that cached results changed — once per frame however
         * many objects changed in it. A batch used to raise this per annotation on
         * every fabric wrapper, and each raise rebuilt the whole table.
         */
        _notifyUpdated() {
            if (this._notifyPending) return;
            this._notifyPending = true;
            const raf = global.requestAnimationFrame || ((f) => setTimeout(f, 16));
            raf(() => {
                this._notifyPending = false;
                try {
                    const wrappers = global.OSDAnnotations?.FabricWrapper?.instances?.() || [];
                    for (const w of wrappers) w?.raiseEvent?.('annotation-measurements-updated');
                } catch { /* non-fatal */ }
            });
        }

        // ─── geometric metrics (zoom-independent) ─────────────────────────────

        /**
         * Area + length in slide px AND physical units (µm²/mm², µm) when the
         * viewer's slide is calibrated. This is the authoritative geometric
         * readout the board / popover / workspace all share.
         */
        getGeometric(viewer, object) {
            const annots = this._annots();
            const areaPx = NS.geometry.areaOf(annots, object);
            const factory = annots?.getAnnotationObjectFactory?.(object?.factoryID);
            const lengthPx = factory && typeof factory.getLength === 'function'
                ? asFinite(factory.getLength(object)) : NaN;
            const conv = NS.geometry.unitConverter(viewer);
            const hasArea = Number.isFinite(areaPx);
            return {
                areaImagePx: areaPx,
                lengthImagePx: lengthPx,
                hasPhysical: conv.hasPhysical,
                // Open shapes (line, polyline, arrow) have a length but no area; the
                // factory says so by returning no area. Their length is a length,
                // not a perimeter — the label depends on this.
                isClosed: hasArea && areaPx > 0,
                areaUm2: conv.areaImagePxToUm2(areaPx),
                areaMm2: conv.areaImagePxToMm2(areaPx),
                lengthUm: conv.lengthImagePxToUm(lengthPx),
                // Never format NaN: the unit ladder happily prints "NaN km²".
                areaLabel: hasArea ? conv.formatArea(areaPx) : null,
                lengthLabel: Number.isFinite(lengthPx) ? conv.formatLength(lengthPx) : null,
            };
        }

        /** area(numerator) / area(denominator), unit-free and exact. */
        areaRatio(viewer, numerator, denominator) {
            return NS.geometry.areaRatio(this._annots(), numerator, denominator);
        }

        /** annotation area / summed area of a denominator set (e.g. tissue layer). */
        areaRatioAgainstSet(viewer, numerator, denominators) {
            return NS.geometry.areaRatioAgainstSet(this._annots(), numerator, denominators);
        }

        /** Summed area ÷ summed area. The form that makes a ratio swappable. */
        areaRatioBetweenSets(viewer, numerators, denominators) {
            return NS.geometry.areaRatioBetweenSets(this._annots(), numerators, denominators);
        }

        /** Closest approach between two sets, in px + µm. */
        nearestDistanceBetweenSets(viewer, fromObjects, targets) {
            const res = NS.geometry.nearestDistanceBetweenSets(this._annots(), fromObjects, targets);
            if (!res) return null;
            const conv = NS.geometry.unitConverter(viewer);
            res.distanceUm = conv.lengthImagePxToUm(res.distancePx);
            res.distanceLabel = conv.formatLength(res.distancePx);
            return res;
        }

        /** per-preset area breakdown of annotations contained in `parent`. */
        composition(viewer, parent, candidates, presetLabelOf) {
            const res = NS.geometry.presetComposition(this._annots(), parent, candidates, presetLabelOf);
            if (!res) return null;
            const conv = NS.geometry.unitConverter(viewer);
            res.parentAreaUm2 = conv.areaImagePxToUm2(res.parentAreaPx);
            // One unit across the breakdown: these rows are read against each other,
            // so a per-row prefix would make the smallest class look comparable to
            // the largest.
            const labels = conv.formatAreaSeries(res.rows.map((row) => row.areaPx));
            res.rows.forEach((row, i) => {
                row.areaUm2 = conv.areaImagePxToUm2(row.areaPx);
                row.areaLabel = labels[i];
            });
            return res;
        }

        /** nearest boundary distance from `from` to a target set, in px + µm. */
        nearestDistance(viewer, from, targets) {
            const res = NS.geometry.nearestDistance(this._annots(), from, targets);
            if (!res) return null;
            const conv = NS.geometry.unitConverter(viewer);
            res.distanceUm = conv.lengthImagePxToUm(res.distancePx);
            res.distanceLabel = conv.formatLength(res.distancePx);
            return res;
        }

        // ─── raster sampling + intensity ──────────────────────────────────────

        /**
         * Slide px per sampled px. From the target µm/px on a calibrated slide,
         * but never so coarse that the region has too few pixels to say anything
         * while the slide itself has more: a 30 µm gland at 1 µm/px is 30 px
         * across, and its nuclei are a handful of pixels each. So the downscale
         * is eased toward native until the longer side reaches `MIN_GOOD_SIDE`.
         */
        _chooseDownscale(viewer, bbox, targetMpp) {
            const imageMpp = NS.sampler.imageMppPerPx(viewer);
            // No calibration → sample at native, letting the pixel cap shrink
            // oversized regions inside the sampler.
            if (!(imageMpp && targetMpp > 0)) return 1;
            const wanted = Math.max(1, targetMpp / imageMpp);
            const longer = Math.max(bbox.width, bbox.height);
            return Math.max(1, Math.min(wanted, longer / MIN_GOOD_SIDE));
        }

        /**
         * Sample the region under `object` off-screen and build the polygon mask
         * on the SAME grid, so intensity/component indices align. `{reason}` when
         * nothing can be measured.
         */
        async sampleAndMask(viewer, object, cfg, signal) {
            const bbox = NS.rasterizer.annotationBboxImagePx(object);
            if (!bbox) return { reason: 'unsupported-shape' };
            // An open path (ruler, polyline, angle) encloses nothing. Its points
            // still span a polygon, and filling that produced confident statistics
            // for the area between a curve and its chord.
            if (!(NS.geometry.areaOf(this._annots(), object) > 0)) return { reason: 'not-area' };

            const targetMpp = Number.isFinite(cfg?.targetMpp) ? cfg.targetMpp : this.lastConfig.targetMpp;
            const downscale = this._chooseDownscale(viewer, bbox, targetMpp);

            const sample = await NS.sampler.sampleRegion(viewer, bbox, {
                space: this._space(),
                downscale,
                minSide: MIN_USEFUL_SIDE,
                source: cfg?.source || 'background-raw',
                maxPixels: DEFAULT_MAX_PIXELS,
                signal,
            });
            if (!sample || !sample.rgba) {
                if (sample?.detail) this.log?.warn('region render failed', sample.detail);
                return { reason: sample?.reason || 'no-sample' };
            }

            const w = sample.width, h = sample.height;
            // Rasterize at the grid the render actually produced (it may have been
            // shrunk to the cap or rounded to the region's aspect ratio).
            const maskResult = NS.rasterizer.rasterizePolygonMaskAt(object, bbox, w, h);
            if (!maskResult) return { reason: 'unsupported-shape' };

            // Gate the mask by the render's alpha: pixels no layer painted (outside
            // the slide, a tile that does not exist, a transparent overlay) are not
            // data. The render composites onto alpha 0 precisely so this test means
            // something — on an opaque backdrop every pixel passed it.
            const rgba = sample.rgba;
            const mask = maskResult.mask;
            let covered = 0, inShape = 0;
            for (let i = 0, a = 3; i < mask.length; i++, a += 4) {
                if (!mask[i]) continue;
                inShape++;
                if (rgba[a] > COVERAGE_ALPHA) covered++;
                else mask[i] = 0;
            }
            const base = { bbox, width: w, height: h, rgba, shapePixels: inShape, coveredPixels: covered };
            if (covered === 0) return { ...base, reason: 'no-coverage' };

            return {
                ...base,
                effectiveDownscale: sample.downscale,
                requestedDownscale: downscale,
                mask,
                intensities: NS.sampler.projectChannel(rgba, channelOf(cfg)),
                source: sample.source,
                renderMs: sample.renderMs,
            };
        }

        // Resolve a config threshold to a concrete number: 'auto' (or a
        // non-finite value) → Otsu on the masked values, falling back to 128
        // only when Otsu can't split (empty / single-valued).
        _resolveThreshold(cfg, maskedValues) {
            const t = cfg?.threshold;
            if (Number.isFinite(t)) return t;
            const otsu = NS.stats.otsuThreshold(maskedValues);
            return Number.isFinite(otsu) ? otsu : 128;
        }

        _maskedValues(s) {
            const arr = new Float32Array(s.coveredPixels);
            for (let i = 0, k = 0; i < s.mask.length; i++) if (s.mask[i]) arr[k++] = s.intensities[i];
            return arr;
        }

        _intensityFrom(s, cfg) {
            const arr = this._maskedValues(s);
            const threshold = this._resolveThreshold(cfg, arr);
            return {
                source: s.source,
                channel: channelOf(cfg),
                pixelCount: arr.length,
                // Share of the shape that had data. Below 1 the region overhangs the
                // slide or a hole in it — the statistics describe the covered part.
                coverage: s.shapePixels ? s.coveredPixels / s.shapePixels : NaN,
                mean: NS.stats.mean(arr),
                median: NS.stats.median(arr),
                histogram: NS.stats.histogram(arr, 64, [0, 255]),
                threshold,
                thresholdAuto: !Number.isFinite(cfg?.threshold),
                percentPositive: NS.stats.percentPositive(arr, threshold),
                effectiveDownscale: s.effectiveDownscale,
            };
        }

        /**
         * Connected components of the pixels at or above `threshold`, in PHYSICAL
         * units: areas and perimeters are converted from raster px (at the
         * effective downscale) via the slide MPP; density is components per mm²
         * of the covered region.
         */
        _componentsFrom(viewer, s, cfg, threshold) {
            const total = s.mask.length;
            const bin = new Uint8Array(total);
            for (let i = 0; i < total; i++) {
                if (s.mask[i] && s.intensities[i] >= threshold) bin[i] = 1;
            }
            const labels = NS.components.labelConnected(bin, s.width, s.height);
            const stats = this._applySizeFilter(NS.components.componentStats(labels), cfg);

            // One raster px covers effectiveDownscale² slide px²; slide px → µm via MPP.
            const imageMpp = NS.sampler.imageMppPerPx(viewer);
            const ds = s.effectiveDownscale || 1;
            const um2PerRasterPx = (imageMpp && imageMpp > 0) ? (imageMpp * ds) * (imageMpp * ds) : NaN;
            const umPerRasterPx = (imageMpp && imageMpp > 0) ? (imageMpp * ds) : NaN;
            const regionMm2 = Number.isFinite(um2PerRasterPx) ? (s.coveredPixels * um2PerRasterPx) / 1e6 : NaN;
            const densityPerMm2 = (Number.isFinite(regionMm2) && regionMm2 > 0) ? stats.count / regionMm2 : NaN;

            return {
                result: {
                    source: s.source,
                    channel: channelOf(cfg),
                    threshold,
                    count: stats.count,
                    meanAreaPx: stats.meanArea,
                    medianAreaPx: stats.medianArea,
                    meanAreaUm2: Number.isFinite(um2PerRasterPx) ? stats.meanArea * um2PerRasterPx : NaN,
                    medianAreaUm2: Number.isFinite(um2PerRasterPx) ? stats.medianArea * um2PerRasterPx : NaN,
                    meanPerimeterUm: Number.isFinite(umPerRasterPx) ? this._mean(stats.perimeters) * umPerRasterPx : NaN,
                    circularities: stats.circularities,
                    densityPerMm2,
                    regionMm2,
                    effectiveDownscale: ds,
                },
                bin,
                labels,
            };
        }

        /** intensity stats (mean/median/%+/histogram) over the masked region. */
        async computeIntensity(viewer, object, cfg, signal) {
            const s = await this.sampleAndMask(viewer, object, cfg, signal);
            return s.reason ? { reason: s.reason } : this._intensityFrom(s, cfg);
        }

        /** Connected-component metrics; see {@link _componentsFrom}. */
        async computeComponents(viewer, object, cfg, signal) {
            const s = await this.sampleAndMask(viewer, object, cfg, signal);
            if (s.reason) return { reason: s.reason };
            const threshold = this._resolveThreshold(cfg, this._maskedValues(s));
            return this._componentsFrom(viewer, s, cfg, threshold).result;
        }

        _applySizeFilter(stats, cfg) {
            const minSize = (cfg?.minSize | 0);
            const maxSize = cfg?.maxSize ? (cfg.maxSize | 0) : 0;
            if (minSize <= 1 && !maxSize) return stats;
            const keep = [];
            for (let i = 0; i < stats.sizes.length; i++) {
                const s = stats.sizes[i];
                if (s < minSize) continue;
                if (maxSize && s > maxSize) continue;
                keep.push(i);
            }
            const sizes = new Uint32Array(keep.length);
            const perimeters = new Uint32Array(keep.length);
            const circularities = new Float32Array(keep.length);
            for (let i = 0; i < keep.length; i++) {
                sizes[i] = stats.sizes[keep[i]];
                perimeters[i] = stats.perimeters[keep[i]];
                circularities[i] = stats.circularities[keep[i]];
            }
            const out = { ...stats, sizes, perimeters, circularities, count: keep.length };
            if (sizes.length) {
                out.meanArea = this._mean(sizes);
                const sorted = Array.from(sizes).sort((a, b) => a - b);
                out.medianArea = sorted[Math.floor(0.5 * (sorted.length - 1))];
            } else {
                out.meanArea = out.medianArea = NaN;
            }
            return out;
        }

        _mean(arr) {
            if (!arr || !arr.length) return NaN;
            let s = 0;
            for (let i = 0; i < arr.length; i++) s += arr[i];
            return s / arr.length;
        }

        // ─── single-object convenience + cache ────────────────────────────────

        /**
         * Sample one object ONCE and derive everything from that sample: intensity
         * statistics and — with `includeComponents` — the positive blobs. The
         * result replaces the object's cache slot and is also returned, so a
         * caller that needs "what did THIS call measure" never has to read the
         * cache back (which can hold an older run when this one was refused).
         *
         * The one code path used by the popover, workspace, and scripting.
         *
         * @param {object} [opts] sampling config, plus:
         * @param {boolean} [opts.includeComponents]
         * @param {boolean} [opts.keepDebug] retain the sampled raster and the
         *        intermediate masks as {@link lastDebug}, for the inspector
         * @param {boolean} [opts.persistConfig=true] `false` leaves `lastConfig`
         *        alone — a script's one-off settings are not the user's
         * @return {Promise<{merged: string[], reason: string|null, stats: object|null}>}
         */
        async computeForObject(viewer, object, opts = {}) {
            const cfg = this._mergeConfig(opts);
            const started = global.performance?.now?.() ?? Date.now();
            let reason = null, stats = null, sample = null, comp = null;
            try {
                sample = await this.sampleAndMask(viewer, object, cfg, opts.signal);
                if (sample.reason) reason = sample.reason;
                else {
                    const intensity = this._intensityFrom(sample, cfg);
                    stats = {
                        mean: intensity.mean,
                        median: intensity.median,
                        percentPositive: intensity.percentPositive,
                        pixelCount: intensity.pixelCount,
                        coverage: intensity.coverage,
                        threshold: intensity.threshold,
                        thresholdAuto: intensity.thresholdAuto,
                        histogram: intensity.histogram,
                        effectiveDownscale: intensity.effectiveDownscale,
                    };
                    if (opts.includeComponents) {
                        comp = this._componentsFrom(viewer, sample, cfg, intensity.threshold);
                        stats.components = comp.result;
                    }
                }
            } catch (err) {
                if (err?.name === 'AbortError') reason = 'aborted';
                else reason = (err && err.message) || String(err);
            }
            const totalMs = (global.performance?.now?.() ?? Date.now()) - started;
            if (stats) this._storeSlot(viewer, object, cfg, stats);
            if (opts.keepDebug) this._captureDebug(viewer, object, cfg, sample, comp, stats, reason, totalMs);
            this.log?.debug('measured', {
                id: object?.incrementId, reason, source: cfg.source, channel: cfg.channel,
                size: sample?.width ? `${sample.width}x${sample.height}` : null,
                renderMs: Math.round(sample?.renderMs || 0), totalMs: Math.round(totalMs),
            });
            if (!opts._silent) this._notifyUpdated();
            return { merged: stats ? Object.keys(stats) : [], reason, stats };
        }

        /**
         * Everything the last `keepDebug` measurement saw, for the inspector and
         * for tests: the sampled raster, the mask after the coverage gate, the
         * thresholded binary, the component labels and the numbers derived from
         * them. One frame is kept — it can be tens of megabytes.
         */
        _captureDebug(viewer, object, cfg, sample, comp, stats, reason, totalMs) {
            this.lastDebug = {
                viewer, object, cfg: { ...cfg }, reason, stats,
                space: this._space(),
                bbox: sample?.bbox || null,
                width: sample?.width || 0,
                height: sample?.height || 0,
                rgba: sample?.rgba || null,
                mask: sample?.mask || null,
                intensities: sample?.intensities || null,
                binary: comp?.bin || null,
                labels: comp?.labels?.labels || null,
                shapePixels: sample?.shapePixels ?? 0,
                coveredPixels: sample?.coveredPixels ?? 0,
                effectiveDownscale: sample?.effectiveDownscale ?? NaN,
                requestedDownscale: sample?.requestedDownscale ?? NaN,
                imageMpp: NS.sampler.imageMppPerPx(viewer),
                renderMs: sample?.renderMs ?? NaN,
                totalMs,
                at: Date.now(),
            };
        }

        _mergeConfig(opts) {
            const threshold = (opts.threshold === 'auto' || Number.isFinite(opts.threshold))
                ? opts.threshold : this.lastConfig.threshold;
            const cfg = {
                source: opts.source || this.lastConfig.source,
                channel: CHANNELS.includes(opts.channel) ? opts.channel : this.lastConfig.channel,
                threshold,
                targetMpp: Number.isFinite(opts.targetMpp) && opts.targetMpp > 0 ? opts.targetMpp : this.lastConfig.targetMpp,
                minSize: opts.minSize,
                maxSize: opts.maxSize,
            };
            if (opts.persistConfig !== false) this.lastConfig = { ...this.lastConfig, ...cfg };
            return cfg;
        }

        /**
         * What the layers a source reads currently look like, as a short hash:
         * which shader layers, in what order, visible or not, with which control
         * values. A measurement of the rendered slide is only current while this
         * is unchanged — switch the visualization or move a colormap slider and
         * the cached mean describes a picture that is no longer on screen.
         * Memoised briefly per viewer: a table asks once per row.
         */
        _renderStamp(viewer) {
            if (!viewer) return 0;
            const now = global.performance?.now?.() ?? Date.now();
            const memo = this._stamps.get(viewer);
            if (memo && now - memo.at < 200) return memo.value;
            let acc = 2166136261 >>> 0;
            const mix = (str) => {
                for (let i = 0; i < str.length; i++) acc = Math.imul(acc ^ str.charCodeAt(i), 16777619) >>> 0;
            };
            try {
                const renderer = viewer.drawer?.renderer;
                for (const id of renderer?.getShaderLayerOrder?.() || []) {
                    const c = renderer.getShaderLayerConfig?.(id) || {};
                    mix(`${id}|${c.type}|${c.visible}|`);
                    try { mix(JSON.stringify([c.params, c.cache]) || ''); } catch (e) { /* cyclic: id/type/visible still count */ }
                }
            } catch (e) { /* no renderer: stamp 0, slots never go stale on it */ }
            this._stamps.set(viewer, { at: now, value: acc });
            return acc;
        }

        /**
         * `'current'` when `object` has statistics for `cfg` that still describe
         * it; `'stale'` when it has statistics for this source and channel that
         * were taken with other settings, another shape or another rendering;
         * `'none'` otherwise. A stale slot is never reported as a result — the
         * surfaces use this only to say "measure again" instead of "not measured".
         */
        cacheState(object, cfg, viewer) {
            const slot = object?._measurements?.[slotKey(cfg)];
            if (!slot) return 'none';
            if (slot.geomVersion !== geometryVersion(object)) return 'stale';
            if (slot.configKey !== configKey(cfg)) return 'stale';
            if (viewer && slot.renderStamp !== this._renderStamp(viewer)) return 'stale';
            return 'current';
        }

        /**
         * Cached statistics of `object` for exactly `cfg`, or null. Pass `viewer`
         * to also require that the rendering has not changed since.
         */
        getCached(object, cfg, viewer) {
            return this.cacheState(object, cfg, viewer) === 'current'
                ? object._measurements[slotKey(cfg)] : null;
        }

        /**
         * The tissue ratio last derived for `object` — annotation area over the
         * area of the tissue mask kept around it. Independent of the sampling
         * slot (it is geometry against a derived mask), so it has its own key.
         * Stale as soon as either side changes: the annotation's shape, or any
         * island of the mask being edited or deleted.
         *
         * @return {{ratio: number, annotationAreaPx: number, tissueAreaPx: number,
         *           islandIds: Array<number|string>, islandCount: number,
         *           clippedByView: boolean, computedAt: number}|null}
         */
        getTissueRatio(object) {
            const slot = object?._measurements?.tissue;
            if (!slot) return null;
            if (slot.geomVersion !== geometryVersion(object)) return null;
            for (const island of slot.islands || []) {
                if (!this._isLive(island.object) || geometryVersion(island.object) !== island.geomVersion) return null;
            }
            return slot;
        }

        /** Is `object` still on an annotation canvas? */
        _isLive(object) {
            const isLive = NS.ui?.picker?.isLive;
            return isLive ? isLive(this._annots(), object) : !!object;
        }

        /**
         * @param {object} data ratio fields; `islands` (the mask's annotation
         *        objects) are remembered with their shape so a later edit is noticed
         */
        setTissueRatio(object, data) {
            if (!object) return;
            if (!object._measurements) object._measurements = {};
            const { islands, ...rest } = data || {};
            object._measurements.tissue = {
                ...rest,
                islands: (islands || []).map((o) => ({ object: o, geomVersion: geometryVersion(o) })),
                geomVersion: geometryVersion(object),
                computedAt: Date.now(),
            };
            this._notifyUpdated();
        }

        /** The mask islands remembered for `object`, whether or not the ratio is still current. */
        tissueIslandsOf(object) {
            return (object?._measurements?.tissue?.islands || []).map((i) => i.object).filter(Boolean);
        }

        /**
         * Replace the slot, never merge: a slot is one run's result under one
         * configuration, and mixing runs is how objects counted at an old
         * threshold ended up beside a % positive at a new one.
         */
        _storeSlot(viewer, object, cfg, stats) {
            if (!object) return;
            const key = slotKey(cfg);
            if (!object._measurements) object._measurements = {};
            object._measurements[key] = {
                ...stats,
                geomVersion: geometryVersion(object),
                configKey: configKey(cfg),
                renderStamp: this._renderStamp(viewer),
                slotKey: key,
                source: cfg.source,
                channel: cfg.channel,
                computedAt: Date.now(),
            };
        }

        clearCacheFor(object) {
            if (object && object._measurements) object._measurements = {};
        }

        clearAllCaches() {
            const fabrics = global.OSDAnnotations?.FabricWrapper?.instances?.() || [];
            for (const f of fabrics) {
                const objs = f?.canvas?.getObjects?.() || [];
                for (const o of objs) if (o && o._measurements) o._measurements = {};
            }
        }

        // ─── batch run over a scope, with real cancellation ───────────────────

        /**
         * Run one metric set over a scope of annotations in a viewer. Returns
         * { done, total, measured, aborted, errors, skipped } — `skipped` counts the
         * refusals per reason. Cancel via {@link cancelActiveRun}.
         */
        async runForScope(viewer, { scope, includeComponents, source, channel, threshold, targetMpp, minSize, maxSize, onProgress } = {}) {
            if (this._activeController) {
                throw new Error('Another measurement run is already in progress.');
            }
            const controller = new AbortController();
            this._activeController = controller;
            const signal = controller.signal;
            const cfg = this._mergeConfig({ source, channel, threshold, targetMpp, minSize, maxSize });

            const objects = this._collectScope(viewer, scope);
            const total = objects.length;
            const errors = [];
            /** @type {Object<string, number>} how many annotations each reason refused */
            const skipped = {};
            let done = 0;
            try {
                for (let i = 0; i < total; i++) {
                    if (signal.aborted) break;
                    const obj = objects[i];
                    let reason = null;
                    try {
                        const res = await this.computeForObject(viewer, obj, {
                            ...cfg, includeComponents, signal, _silent: true,
                        });
                        reason = res.reason;
                    } catch (err) {
                        reason = err?.name === 'AbortError' ? 'aborted' : (err?.message || String(err));
                    }
                    if (reason && reason !== 'aborted') {
                        errors.push({ object: obj, reason });
                        skipped[reason] = (skipped[reason] || 0) + 1;
                    }
                    done++;
                    onProgress?.({ done, total, skipped: errors.length });
                    if ((i % BATCH_YIELD_EVERY) === BATCH_YIELD_EVERY - 1) {
                        this._notifyUpdated();
                        await new Promise((r) => (global.requestAnimationFrame || setTimeout)(r, 16));
                    }
                }
            } finally {
                this._activeController = null;
                this._notifyUpdated();
            }
            return { done, total, measured: done - errors.length, aborted: signal.aborted, errors, skipped };
        }

        get running() { return !!this._activeController; }

        cancelActiveRun() {
            this._activeController?.abort();
            this._activeController = null;
        }

        /**
         * The annotation objects a scope stands for. Public because the UI needs
         * exactly this list to render a table before anything has been sampled.
         * @param {OpenSeadragon.Viewer} viewer
         * @param {{kind: 'list'|'preset'|'selection'|'visible'|'all', list?: object[], presetID?: any}} scope
         * @return {fabric.Object[]}
         */
        collectScope(viewer, scope) {
            return this._collectScope(viewer, scope);
        }

        _collectScope(viewer, scope) {
            if (!scope) return [];
            if (scope.kind === 'list' && Array.isArray(scope.list)) return scope.list.filter(Boolean);

            const annots = this._annots();
            const fabric = viewer ? annots?.getFabric?.(viewer) : null;
            const fabrics = fabric ? [fabric] : (global.OSDAnnotations?.FabricWrapper?.instances?.() || []);
            const out = [];
            for (const f of fabrics) {
                const objs = f?.canvas?.getObjects?.() || [];
                for (const o of objs) {
                    if (!f.isAnnotation?.(o)) continue;
                    if (scope.kind === 'preset' && o.presetID !== scope.presetID) continue;
                    if (scope.kind === 'selection') {
                        const sel = new Set((f.getSelectedAnnotations?.() || []).map((s) => s?.incrementId));
                        if (!sel.has(o.incrementId)) continue;
                    }
                    if (scope.kind === 'visible' && !this._isVisibleInViewer(viewer, o)) continue;
                    out.push(o);
                }
            }
            return out;
        }

        /**
         * What annotation coordinates are in. The gl-backed `OSDAnnotations` shim hands
         * out annotations-gl's objects, in the slide's GLOBAL pixels; the fabric engine
         * draws in the referenced image's own.
         */
        _space() {
            return global.OSDAnnotations?.isLegacyShim ? 'global' : 'reference';
        }

        _isVisibleInViewer(viewer, o) {
            if (this._space() === 'global') {
                const r = o.getBoundingRect?.(true, true);
                const v = viewer?.regionFrames?.viewportBounds?.();
                if (!r || !v) return true;
                return !(r.left + r.width < v.x || r.top + r.height < v.y || r.left > v.x + v.width || r.top > v.y + v.height);
            }
            const image = viewer?.scalebar?.getReferencedTiledImage?.() || viewer?.world?.getItemAt?.(0);
            const r = o.getBoundingRect?.(true, true);
            const v = image ? viewBoundsImagePx(viewer, image) : null;
            if (!r || !v) return true;
            return !(r.left + r.width < v.x || r.top + r.height < v.y || r.left > v.x + v.width || r.top > v.y + v.height);
        }
    }

    /**
     * What the viewport shows, as an axis-aligned box in `image` pixels. With a
     * rotated viewport `getBounds()` is a ROTATED rect: its `x/y/width/height` are
     * not a box, and reading them as one put on-screen annotations outside the
     * "visible" scope. The box of its four corners is used instead — it
     * over-covers the corners of a rotated view, which errs toward including.
     */
    function viewBoundsImagePx(viewer, image) {
        const b = viewer?.viewport?.getBounds?.(true);
        if (!b || !image?.viewportToImageCoordinates) return null;
        const corners = typeof b.getTopLeft === 'function'
            ? [b.getTopLeft(), b.getTopRight(), b.getBottomRight(), b.getBottomLeft()]
            : [{ x: b.x, y: b.y }, { x: b.x + b.width, y: b.y },
                { x: b.x + b.width, y: b.y + b.height }, { x: b.x, y: b.y + b.height }];
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const c of corners) {
            const p = image.viewportToImageCoordinates(c.x, c.y);
            x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x);
            y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y);
        }
        return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    }

    NS.viewBoundsImagePx = viewBoundsImagePx;
    NS.configKey = configKey;
    NS.MeasurementEngine = MeasurementEngine;
    NS.geometryVersion = geometryVersion;
    NS.slotKey = slotKey;
})(typeof window !== 'undefined' ? window : globalThis);
