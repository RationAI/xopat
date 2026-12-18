(function (global) {
    'use strict';

    const NS = global.AnnotationMeasurements = global.AnnotationMeasurements || {};

    // Channel extraction. RGBA is Uint8Clamped; we project to a single
    // Float32Array in [0, 255]. Luminance uses Rec. 709 weights.
    function projectChannel(rgba, channel) {
        const n = rgba.length / 4 | 0;
        const out = new Float32Array(n);
        switch (channel) {
            case 'R': for (let i = 0, j = 0; i < n; i++, j += 4) out[i] = rgba[j]; break;
            case 'G': for (let i = 0, j = 1; i < n; i++, j += 4) out[i] = rgba[j]; break;
            case 'B': for (let i = 0, j = 2; i < n; i++, j += 4) out[i] = rgba[j]; break;
            case 'A': for (let i = 0, j = 3; i < n; i++, j += 4) out[i] = rgba[j]; break;
            case 'V':
                // HSV value = max(R,G,B). Colormap-agnostic: captures signal in
                // pseudo-coloured / fluorescence renders (e.g. magenta, which
                // luminance — 72% green-weighted — reads as near-zero).
                for (let i = 0, j = 0; i < n; i++, j += 4) {
                    out[i] = Math.max(rgba[j], rgba[j + 1], rgba[j + 2]);
                }
                break;
            case 'L':
            default:
                for (let i = 0, j = 0; i < n; i++, j += 4) {
                    out[i] = 0.2126 * rgba[j] + 0.7152 * rgba[j + 1] + 0.0722 * rgba[j + 2];
                }
                break;
        }
        return out;
    }

    // ─── off-screen sampling ───────────────────────────────────────────────
    //
    // Sampling must not depend on the live viewport's zoom/pan, so the region is
    // rendered off-screen. That is core's job (`visualization.renderRegionPixels`):
    // it owns the standalone drawer, the detached mirror images that load the
    // tiles a region needs, the per-viewer serialisation of passes, the wait for
    // those tiles and the completeness verdict. This module used to carry a
    // private copy of all of it — its own drawer, its own layer harvesting, a
    // retry loop and a raw `gl.readPixels` — and each piece drifted: it composited
    // onto the opaque backdrop (so unpainted pixels were measured as white), it
    // could not find the background layers of an overlaid split, and it waited on
    // images its configuration never drew.

    /**
     * The core visualization API bound to `viewer`. The user's own gesture (the
     * Measure button, a script they approved) is the request, so no consent
     * prompt — the same binding annotations-gl uses for its tools.
     */
    function pixelApi(viewer) {
        const base = global.APPLICATION_CONTEXT?.Scripting?.getApi?.('visualization');
        if (!base?.bindInvocationContext || !viewer) return null;
        const uid = viewer.uniqueId;
        return base.bindInvocationContext({
            scriptingContext: {
                id: `__annotation_measurements_${uid}__`,
                getActiveViewerContextId: () => uid,
                activeViewerContextId: uid,
                isConsentDialogBypassed: () => false,
                pixelReadPreapproved: true,
            },
        });
    }

    /**
     * Micrometers-per-pixel of the referenced slide, or undefined when the
     * slide has no physical calibration. Sourced from the per-viewer scalebar.
     */
    function imageMppPerPx(viewer) {
        const sb = viewer?.scalebar;
        if (!sb) return undefined;
        // An uncalibrated slide is given `pixelsPerMeter = 1` plus a px renderer
        // (src/classes/app/scalebar-utilities.ts). `1` is truthy, so every naive guard
        // reports one metre per pixel as a real calibration — that is where
        // "1000000.000 µm/px" came from. There is no `isCalibrated` flag in the repo, so
        // defer to the authority that already decides the on-canvas label: the scalebar
        // renders `px` exactly when it has nothing physical to show.
        if (typeof sb.lengthMetric === 'function' && sb.lengthMetric() === 'px') return undefined;
        // `micronsPerPixel()` is the scalebar's own accessor for exactly this; prefer it
        // over re-deriving 1e6/pixelsPerMeter so there is one definition of the slide
        // scale. The fallback covers a scalebar built before that accessor existed.
        if (typeof sb.micronsPerPixel === 'function') {
            const mpp = sb.micronsPerPixel();
            if (typeof mpp === 'number' && mpp > 0) return mpp;
        }
        if (typeof sb.pixelsPerMeter === 'number' && sb.pixelsPerMeter > 0) {
            return 1e6 / sb.pixelsPerMeter;
        }
        return undefined;
    }

    /**
     * Which world item a bbox is rendered from, and where on it — what the core
     * region render takes. The render is axis-aligned and unmirrored, so a box
     * seen through a rotated or mirrored region would come back turned against
     * the annotation's mask: refused rather than measured wrong.
     *
     * @param {'reference'|'global'} space what `bbox` is in. `reference`: the
     *        referenced image's own pixels (the fabric engine's canvas). `global`:
     *        the slide's global pixels (annotations-gl), placed through the region
     *        holding the box (`viewer.regionFrames`).
     * @return {{refIndex: number, region: {x,y,width,height}}|{reason: string}}
     */
    function renderTargetOf(viewer, image, bbox, space) {
        if (space === 'global') {
            const frames = viewer.regionFrames;
            if (!frames?.frameFor) return { reason: 'no-image' };
            const box = { minX: bbox.x, minY: bbox.y, maxX: bbox.x + bbox.width, maxY: bbox.y + bbox.height };
            const frame = frames.frameFor(box);
            if (!frame) return { reason: 'not-on-region' };
            // Only the region's own transform counts: the render works on the item,
            // so the viewport's rotation or flip does not enter into it.
            const ti = frame.tiledImage;
            const rot = (((typeof ti?.getRotation === 'function' ? ti.getRotation(true) : 0) || 0) % 360 + 360) % 360;
            const flip = typeof ti?.getFlip === 'function' ? ti.getFlip() === true : frame.flip === true;
            if (Math.min(rot, 360 - rot) > 1e-9 || flip) return { reason: 'rotated-region' };
            return frames.renderTarget(box) || { reason: 'not-on-region' };
        }
        const world = viewer.world;
        for (let i = 0, n = world?.getItemCount?.() ?? 0; i < n; i++) {
            if (world.getItemAt(i) === image) {
                return { refIndex: i, region: { x: bbox.x, y: bbox.y, width: bbox.width, height: bbox.height } };
            }
        }
        return { reason: 'no-image' };
    }

    /**
     * Output grid for a bbox: `downscale` slide px per output px, shrunk
     * isotropically when that would exceed `maxPixels`.
     */
    function outputSize(bbox, downscale, maxPixels) {
        let w = Math.max(1, Math.round(bbox.width / downscale));
        let h = Math.max(1, Math.round(bbox.height / downscale));
        if (w * h > maxPixels) {
            const s = Math.sqrt((w * h) / maxPixels);
            w = Math.max(1, Math.round(w / s));
            h = Math.max(1, Math.round(h / s));
        }
        return { width: w, height: h };
    }

    /**
     * Render a slide-pixel region off-screen and read it back as RGBA,
     * independent of the current viewport zoom/pan. Alpha is real: 0 wherever no
     * layer painted (outside the slide, a tile that does not exist), which is
     * what lets the engine keep such pixels out of the statistics.
     *
     * @param {object} viewer OpenSeadragon viewer that owns the region.
     * @param {{x,y,width,height}} bboxImagePx bbox to sample (see `opts.space`).
     * @param {object} opts
     * @param {number} [opts.downscale] slide-px per output-px (≥1).
     * @param {number} [opts.maxPixels] hard cap on output pixels.
     * @param {number} [opts.minSide] refuse (`too-small`) when the longer output
     *        side would be shorter than this — decided before anything is rendered.
     * @param {'background-raw'|'rendered'} [opts.source] which layer stack to
     *        read. `background-raw` is the slide image alone; `rendered` is what
     *        the user sees (falls back to the slide when no layer is visible).
     * @param {'reference'|'global'} [opts.space] see {@link renderTargetOf}.
     * @param {number} [opts.timeoutMs] budget for the tile wait of this render.
     * @param {AbortSignal} [opts.signal]
     * @returns {Promise<{rgba:Uint8ClampedArray,width,height,downscale,source,renderMs}|
     *                    {rgba:null,reason:string,detail?:string}>}
     */
    async function sampleRegion(viewer, bboxImagePx, opts = {}) {
        if (!viewer || !bboxImagePx) return { rgba: null, reason: 'bad-args' };
        if (!(bboxImagePx.width > 0) || !(bboxImagePx.height > 0)) {
            return { rgba: null, reason: 'empty-bbox' };
        }
        const image = viewer.scalebar?.getReferencedTiledImage?.() || viewer.world?.getItemAt?.(0);
        if (!image) return { rgba: null, reason: 'no-image' };

        const source = opts.source === 'rendered' ? 'rendered' : 'background-raw';
        const downscale = Math.max(1, opts.downscale || 1);
        const maxPixels = Number.isFinite(opts.maxPixels) ? opts.maxPixels : 8 * 1024 * 1024;
        const size = outputSize(bboxImagePx, downscale, maxPixels);
        // Decided here, before the render: refusing a 3-pixel sample after waiting
        // for its tiles was the slowest possible way to say no.
        if (opts.minSide > 0 && Math.max(size.width, size.height) < opts.minSide) {
            return { rgba: null, reason: 'too-small' };
        }

        const target = renderTargetOf(viewer, image, bboxImagePx, opts.space);
        if (target.reason) return { rgba: null, reason: target.reason };

        const api = pixelApi(viewer);
        if (!api?.renderRegionPixels) return { rgba: null, reason: 'no-api' };
        if (opts.signal?.aborted) return { rgba: null, reason: 'aborted' };

        const started = global.performance?.now?.() ?? Date.now();
        let out;
        try {
            out = await api.renderRegionPixels({
                region: target.region,
                refIndex: target.refIndex,
                size,
                layers: source === 'rendered' ? 'active' : 'background',
                transparent: true,
                maxPixels,
                pixelFormat: 'typed',
                ...(Number.isFinite(opts.timeoutMs) ? { timeoutMs: opts.timeoutMs } : {}),
                label: 'annotation measurement',
            });
        } catch (e) {
            return { rgba: null, reason: 'render-failed', detail: (e && e.message) || String(e) };
        }
        if (opts.signal?.aborted) return { rgba: null, reason: 'aborted' };
        // Refuse rather than measure a frame the renderer says is incomplete: a
        // wrong number here is indistinguishable from a right one. A stalled pass
        // is not retried — `stalled` means no further tile can arrive.
        if (!out || out.isComplete === false) {
            return { rgba: null, reason: out?.stalled ? 'render-stalled' : 'not-fully-loaded' };
        }
        return {
            rgba: out.data,
            width: out.width,
            height: out.height,
            // From the grid actually produced: the render keeps the region's aspect
            // ratio and may round a side differently than `outputSize` did.
            downscale: bboxImagePx.width / out.width,
            source,
            renderMs: (global.performance?.now?.() ?? Date.now()) - started,
        };
    }

    NS.sampler = {
        projectChannel,
        sampleRegion,
        renderTargetOf,
        outputSize,
        imageMppPerPx,
    };
})(typeof window !== 'undefined' ? window : globalThis);
