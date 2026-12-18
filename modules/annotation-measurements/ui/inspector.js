(function (global) {
    'use strict';

    /**
     * The sample inspector — what a pixel measurement actually read.
     *
     * Every pixel metric is a chain: render the region off-screen → keep the
     * pixels inside the shape that have data → project one channel → cut at a
     * threshold → label the blobs. A wrong link gives a number that looks exactly
     * like a right one, and until this window existed none of the links could be
     * looked at. It shows each stage of the LAST single measurement as an image
     * (optionally laid over the slide where it was taken), the histogram with the
     * cut, and the facts a result depends on: grid size, resolution, how much of
     * the shape had data, timings.
     *
     * It reads `engine.lastDebug`, which a measurement fills only when asked
     * (`keepDebug`) — single measurements from the panel and the popover do,
     * batches do not.
     *
     * The pure half (`views`, `renderView`, `describe`) has no DOM in it and is
     * what the unit tests drive; a script or a test can reach the same data
     * through `AnnotationMeasurements.debug`.
     */
    const NS = global.AnnotationMeasurements = global.AnnotationMeasurements || {};
    const UI_NS = NS.ui = NS.ui || {};

    /** Longest side of a stage preview, in pixels; larger samples are subsampled. */
    const PREVIEW_MAX = 768;
    const VIEWS = ['sampled', 'counted', 'intensity', 'positive', 'objects'];
    /** Marks "positive" in the stage images. Fixed, not a theme colour: it is data. */
    const POSITIVE = [255, 0, 200];

    /** The stages `frame` can show: objects need a component pass, the rest a sample. */
    function views(frame) {
        if (!frame?.rgba) return [];
        if (!frame.mask) return ['sampled'];
        return VIEWS.filter((v) => v !== 'objects' || !!frame.labels);
    }

    /** A stable, well-spread colour per component label. */
    function labelColor(label) {
        const h = Math.imul(label, 2654435761) >>> 0;
        return [64 + (h & 0x7f), 64 + ((h >>> 8) & 0x7f), 64 + ((h >>> 16) & 0x7f)];
    }

    /**
     * One stage of a debug frame as RGBA, nearest-neighbour subsampled so the
     * longer side is at most `maxSide`. Pixels that were not counted are fully
     * transparent in every stage but `sampled`, so the image doubles as an
     * overlay on the slide.
     *
     * @return {{data: Uint8ClampedArray, width: number, height: number}|null}
     */
    function renderView(frame, view, maxSide = PREVIEW_MAX) {
        if (!frame?.rgba || !frame.width || !frame.height) return null;
        const W = frame.width, H = frame.height;
        const step = Math.max(1, Math.ceil(Math.max(W, H) / maxSide));
        const w = Math.ceil(W / step), h = Math.ceil(H / step);
        const out = new Uint8ClampedArray(w * h * 4);
        const { rgba, mask, intensities, labels } = frame;
        const threshold = frame.stats?.threshold;

        for (let y = 0, o = 0; y < h; y++) {
            for (let x = 0; x < w; x++, o += 4) {
                const i = (y * step) * W + (x * step);
                const p = i * 4;
                if (view === 'sampled' || !mask) {
                    out[o] = rgba[p]; out[o + 1] = rgba[p + 1]; out[o + 2] = rgba[p + 2]; out[o + 3] = rgba[p + 3];
                    continue;
                }
                if (!mask[i]) continue;   // not counted → transparent
                if (view === 'counted') {
                    out[o] = rgba[p]; out[o + 1] = rgba[p + 1]; out[o + 2] = rgba[p + 2];
                } else if (view === 'objects' && labels) {
                    if (!labels[i]) continue;
                    const c = labelColor(labels[i]);
                    out[o] = c[0]; out[o + 1] = c[1]; out[o + 2] = c[2];
                } else {
                    const v = intensities ? intensities[i] : 0;
                    if (view === 'positive' && Number.isFinite(threshold) && v >= threshold) {
                        out[o] = POSITIVE[0]; out[o + 1] = POSITIVE[1]; out[o + 2] = POSITIVE[2];
                    } else {
                        out[o] = out[o + 1] = out[o + 2] = v;
                    }
                }
                out[o + 3] = 255;
            }
        }
        return { data: out, width: w, height: h };
    }

    /**
     * The facts of a debug frame as plain values — what the window lists, what
     * "Copy details" puts on the clipboard, and what a test asserts on. No pixel
     * buffers and nothing that identifies the slide.
     */
    function describe(frame) {
        if (!frame) return null;
        const mpp = frame.imageMpp;
        const s = frame.stats || {};
        return {
            annotationId: frame.object?.incrementId ?? null,
            reason: frame.reason || null,
            source: frame.cfg?.source,
            channel: frame.cfg?.channel,
            thresholdRequested: frame.cfg?.threshold,
            targetMpp: frame.cfg?.targetMpp,
            space: frame.space,
            bbox: frame.bbox ? { ...frame.bbox } : null,
            width: frame.width,
            height: frame.height,
            requestedDownscale: frame.requestedDownscale,
            effectiveDownscale: frame.effectiveDownscale,
            effectiveMpp: mpp && Number.isFinite(frame.effectiveDownscale) ? mpp * frame.effectiveDownscale : null,
            shapePixels: frame.shapePixels,
            coveredPixels: frame.coveredPixels,
            coverage: frame.shapePixels ? frame.coveredPixels / frame.shapePixels : null,
            threshold: s.threshold ?? null,
            thresholdAuto: s.thresholdAuto ?? null,
            mean: s.mean ?? null,
            median: s.median ?? null,
            percentPositive: s.percentPositive ?? null,
            componentCount: s.components?.count ?? null,
            densityPerMm2: s.components?.densityPerMm2 ?? null,
            renderMs: Number.isFinite(frame.renderMs) ? Math.round(frame.renderMs) : null,
            totalMs: Number.isFinite(frame.totalMs) ? Math.round(frame.totalMs) : null,
        };
    }

    /** Bars of a 64-bin histogram with the threshold as a vertical line. */
    function drawHistogram(canvas, histogram, threshold, colors = {}) {
        const ctx = canvas?.getContext?.('2d');
        if (!ctx) return;
        const w = canvas.width, h = canvas.height;
        ctx.clearRect(0, 0, w, h);
        const bins = histogram?.bins;
        if (!bins?.length) return;
        let max = 0;
        for (let i = 0; i < bins.length; i++) if (bins[i] > max) max = bins[i];
        if (!max) return;
        const lo = histogram.lo ?? 0, hi = histogram.hi ?? 255;
        const bw = w / bins.length;
        for (let i = 0; i < bins.length; i++) {
            const binLo = lo + (i / bins.length) * (hi - lo);
            const bh = Math.round((bins[i] / max) * (h - 2));
            ctx.fillStyle = Number.isFinite(threshold) && binLo >= threshold
                ? (colors.positive || `rgb(${POSITIVE.join(',')})`) : (colors.negative || '#8a8a8a');
            ctx.fillRect(Math.floor(i * bw), h - bh, Math.max(1, Math.ceil(bw) - 1), bh);
        }
        if (Number.isFinite(threshold)) {
            const x = Math.round(((threshold - lo) / (hi - lo)) * w) + 0.5;
            ctx.strokeStyle = colors.line || '#000';
            ctx.beginPath();
            ctx.moveTo(x, 0);
            ctx.lineTo(x, h);
            ctx.stroke();
        }
    }

    let InspectorClass = null;

    function defineInspector() {
        if (InspectorClass) return InspectorClass;
        const UI = global.UI;
        const { div, span, button, canvas, select, option, label, input } = global.van.tags;
        const fmt = UI_NS.format;

        InspectorClass = class MeasurementInspector {
            constructor({ module }) {
                this.module = module;
                this.t = (k, v) => module.t(k, v);
                this.view = 'positive';
                this.onSlide = false;
                this._window = null;
                this._shownAt = 0;
                this._overlay = null;
                // The engine announces every change of its cache; a new debug
                // frame arrives with one.
                module.annotations?.addFabricHandler?.('annotation-measurements-updated', () => {
                    if (this._window && this.engine.lastDebug?.at !== this._shownAt) this.render();
                });
            }

            get engine() { return this.module.getEngine(); }

            open() {
                if (!this._window) this._build();
                this.render();
            }

            close() { this._window?.close(); }

            _build() {
                this.title = span({ class: 'font-medium truncate' }, '');
                this.status = span({ class: 'text-xs shrink-0' }, '');
                this.viewSelect = select({
                    class: 'select select-xs',
                    style: 'max-width: 11rem;',
                    title: this.t('inspector.stageHint'),
                    onchange: (e) => { this.view = e.target.value; this.render(); },
                });
                this.onSlideBox = input({
                    type: 'checkbox', class: 'checkbox checkbox-xs',
                    onchange: (e) => { this.onSlide = !!e.target.checked; this._syncOverlay(); },
                });
                // Explicit size: the preview is scaled by CSS to the window width,
                // and `pixelated` keeps sample pixels square instead of smoothing
                // them into something the sampler never saw.
                this.preview = canvas({
                    class: 'bg-base-300 rounded',
                    style: 'width: 100%; max-height: 16rem; object-fit: contain; image-rendering: pixelated;',
                });
                this.histogram = canvas({
                    width: 256, height: 48, class: 'bg-base-200 rounded',
                    style: 'width: 100%; height: 3rem;',
                    title: this.t('inspector.histogramHint'),
                });
                this.facts = div({ class: 'space-y-0.5 text-xs' });
                this.emptyHint = div({ class: 'text-xs opacity-70 hidden' }, this.t('inspector.empty'));

                const body = div(
                    { class: 'flex flex-col gap-1.5 text-sm min-w-0' },
                    div({ class: 'flex items-center justify-between gap-2 min-w-0' }, this.title, this.status),
                    this.emptyHint,
                    this.content = div(
                        { class: 'flex flex-col gap-1.5 min-w-0' },
                        div({ class: 'flex items-center gap-2 flex-wrap' },
                            this.viewSelect,
                            label({ class: 'flex items-center gap-1 text-xs', title: this.t('inspector.onSlideHint') },
                                this.onSlideBox, this.t('inspector.onSlide'))),
                        this.preview,
                        this.histogram,
                        this.facts,
                    ),
                    div({ class: 'flex items-center gap-1 pt-1' },
                        button({
                            type: 'button', class: 'btn btn-xs btn-primary',
                            title: this.t('inspector.remeasureHint'),
                            onclick: () => this._remeasure(),
                        }, this.t('inspector.remeasure')),
                        button({
                            type: 'button', class: 'btn btn-xs btn-ghost',
                            title: this.t('inspector.copyHint'),
                            onclick: () => this._copy(),
                        }, this.t('inspector.copy'))),
                );
                this._window = new UI.FloatingWindow({
                    id: 'annotation-measurements-inspector',
                    title: this.t('inspector.title'),
                    width: 360,
                    height: 560,
                    closable: true,
                    onClose: () => { this._removeOverlay(); this._window = null; },
                }, body);
                USER_INTERFACE.addHtml(this._window, this.module.id);
            }

            render() {
                if (!this._window) return;
                const frame = this.engine.lastDebug;
                this._shownAt = frame?.at || 0;
                const available = views(frame);
                this.emptyHint.classList.toggle('hidden', !!frame);
                this.content.classList.toggle('hidden', !frame);
                if (!frame) {
                    this.title.textContent = '';
                    this.status.textContent = '';
                    this._removeOverlay();
                    return;
                }

                this.title.textContent = fmt.annotationLabel(this.module.annotations, frame.object, this.t);
                this.status.textContent = frame.reason ? fmt.reasonText(this.t, frame.reason, 1) : this.t('inspector.ok');
                this.status.classList.toggle('text-warning', !!frame.reason);
                this.status.classList.toggle('text-success', !frame.reason);

                if (!available.includes(this.view)) this.view = available.includes('positive') ? 'positive' : available[0];
                this.viewSelect.replaceChildren(...available.map((v) =>
                    option({ value: v, selected: v === this.view }, this.t(`inspector.stage.${v}`))));

                const image = renderView(frame, this.view);
                this.preview.classList.toggle('hidden', !image);
                if (image) this._paint(this.preview, image);
                drawHistogram(this.histogram, frame.stats?.histogram, frame.stats?.threshold);
                this.histogram.classList.toggle('hidden', !frame.stats?.histogram);

                this.facts.replaceChildren(...this._factRows(describe(frame), frame).map(([k, v, warn]) =>
                    div({ class: 'flex justify-between gap-3' },
                        span({ class: 'opacity-70' }, k),
                        span({ class: `font-mono text-right${warn ? ' text-warning' : ''}` }, v))));
                this._syncOverlay();
            }

            _paint(target, image) {
                target.width = image.width;
                target.height = image.height;
                target.getContext('2d')?.putImageData(new ImageData(image.data, image.width, image.height), 0, 0);
            }

            _factRows(d, frame) {
                const t = this.t;
                const n = (v, digits = 1) => (Number.isFinite(v) ? v.toFixed(digits) : fmt.EMPTY);
                const rows = [
                    [t('inspector.fact.settings'), `${t(`channelSource.${d.source}`)} · ${t(`channels.${d.channel}`)}`],
                ];
                if (d.bbox) {
                    rows.push([t('inspector.fact.region'),
                        `${Math.round(d.bbox.x)}, ${Math.round(d.bbox.y)} · ${Math.round(d.bbox.width)}×${Math.round(d.bbox.height)} px`]);
                }
                if (d.width) {
                    rows.push([t('inspector.fact.grid'), `${d.width}×${d.height} px`]);
                    // Sampled finer than asked (a small region) or coarser (the pixel
                    // cap) — either way the result was not taken at the set resolution.
                    const offTarget = Number.isFinite(d.requestedDownscale) && Number.isFinite(d.targetMpp) && d.effectiveMpp
                        && Math.abs(d.effectiveMpp - d.targetMpp) > 0.05 * d.targetMpp;
                    rows.push([t('inspector.fact.resolution'), d.effectiveMpp
                        ? t('inspector.resolutionValue', { mpp: n(d.effectiveMpp, 3), target: n(d.targetMpp, 2) })
                        : t('inspector.resolutionPx', { downscale: n(d.effectiveDownscale, 2) }), offTarget]);
                    rows.push([t('inspector.fact.coverage'),
                        t('inspector.coverageValue', { covered: d.coveredPixels, total: d.shapePixels, pct: fmt.pct(d.coverage) }),
                        d.coverage !== null && d.coverage < 0.995]);
                }
                if (Number.isFinite(d.threshold)) {
                    rows.push([t('inspector.fact.threshold'),
                        t(d.thresholdAuto ? 'inspector.thresholdAuto' : 'inspector.thresholdFixed', { value: Math.round(d.threshold) })]);
                    rows.push([t('metrics.mean'), n(d.mean)], [t('metrics.median'), n(d.median)],
                        [t('metrics.percentPositive'), fmt.pct(d.percentPositive)]);
                }
                if (d.componentCount !== null) rows.push([t('metrics.components'), String(d.componentCount)]);
                if (d.totalMs !== null) {
                    rows.push([t('inspector.fact.timing'), t('inspector.timingValue', { render: d.renderMs ?? fmt.EMPTY, total: d.totalMs })]);
                }
                const state = this.engine.cacheState(frame.object, this.module.samplingConfig(), frame.viewer);
                rows.push([t('inspector.fact.cache'), t(`inspector.cache.${state}`), state === 'stale']);
                return rows;
            }

            // ── on-slide overlay ────────────────────────────────────────────

            /** Where a frame's bbox sits in its viewer, in viewport coordinates. */
            _viewportRect(frame) {
                const viewer = frame.viewer, b = frame.bbox;
                const OSD = global.OpenSeadragon;
                if (!viewer || !b || !OSD) return null;
                if (frame.space === 'global') {
                    const r = viewer.regionFrames?.boxToViewport?.({ minX: b.x, minY: b.y, maxX: b.x + b.width, maxY: b.y + b.height });
                    return r ? new OSD.Rect(r.x, r.y, r.width, r.height) : null;
                }
                const image = viewer.scalebar?.getReferencedTiledImage?.() || viewer.world?.getItemAt?.(0);
                return image?.imageToViewportRectangle?.(b.x, b.y, b.width, b.height) || null;
            }

            _syncOverlay() {
                const frame = this.engine.lastDebug;
                this._removeOverlay();
                if (!this.onSlide || !frame || !this._window) return;
                const image = renderView(frame, this.view);
                const rect = this._viewportRect(frame);
                if (!image || !rect) return;
                const element = canvas({ style: 'pointer-events: none; opacity: 0.65; image-rendering: pixelated;' });
                this._paint(element, image);
                try {
                    frame.viewer.addOverlay({ element, location: rect });
                    this._overlay = { viewer: frame.viewer, element };
                } catch (e) {
                    APPLICATION_CONTEXT.log(`module.${this.module.id}`).warn('inspector overlay failed', e);
                }
            }

            _removeOverlay() {
                if (!this._overlay) return;
                try { this._overlay.viewer.removeOverlay(this._overlay.element); } catch (e) { /* viewer gone */ }
                this._overlay = null;
            }

            // ── actions ─────────────────────────────────────────────────────

            async _remeasure() {
                const frame = this.engine.lastDebug;
                if (!frame?.object || this.engine.running) return;
                await this.engine.computeForObject(frame.viewer, frame.object, {
                    ...this.module.samplingConfig(), includeComponents: true, keepDebug: true,
                });
                this.render();
            }

            async _copy() {
                const text = JSON.stringify(describe(this.engine.lastDebug), null, 2);
                try {
                    await navigator.clipboard.writeText(text);
                    global.Dialogs?.show?.(this.t('inspector.copied'), 2500, global.Dialogs.MSG_INFO);
                } catch (e) {
                    global.Dialogs?.show?.(this.t('copyFailed'), 4000, global.Dialogs.MSG_WARN);
                }
            }
        };
        return InspectorClass;
    }

    UI_NS.inspector = { VIEWS, views, renderView, describe, drawHistogram, labelColor };
    UI_NS.createInspector = (options) => new (defineInspector())(options);

    /**
     * Console / test access to the same data, without opening any window:
     *   AnnotationMeasurements.debug.last()          // facts of the last kept sample
     *   AnnotationMeasurements.debug.frame()         // … with its buffers
     *   AnnotationMeasurements.debug.stage('positive') // one stage as RGBA
     */
    NS.debug = {
        frame: () => global.singletonModule?.('annotation-measurements')?.getEngine?.().lastDebug || null,
        last: () => describe(NS.debug.frame()),
        stage: (view, maxSide) => renderView(NS.debug.frame(), view, maxSide),
        open: () => global.singletonModule?.('annotation-measurements')?.openInspector?.(),
    };
})(typeof window !== 'undefined' ? window : globalThis);
