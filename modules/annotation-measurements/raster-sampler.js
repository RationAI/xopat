(function (global) {
    'use strict';

    const NS = global.AnnotationMeasurements = global.AnnotationMeasurements || {};

    /**
     * Redraws allowed while the renderer reports an incomplete frame. A cold drawer
     * needs a frame boundary or two; beyond that the region genuinely has no tiles
     * and the sample is refused rather than measured.
     */
    const DRAW_ATTEMPTS = 4;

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

    // ─── background source resolution ──────────────────────────────────────
    //
    // Deterministic sampling must not depend on the live viewport's zoom/pan.
    // We render an explicit image-space region off-screen through the
    // standalone flex-drawer, which supports an explicit `view` object
    // ({bounds, center, rotation, zoom}) — the same primitive
    // `navigatorThumbnail` (src/external/osd_tools.js) uses to render a whole
    // slide off-screen. Here we generalize it to an arbitrary sub-region.
    //
    // Tile availability: the live world's tiled image only has tiles for the
    // levels/regions currently on screen. To render an off-screen region at a
    // chosen level we drive tile loading on a *synthetic* tiled image built
    // from the same source (cached per viewer+source so repeated measurements
    // don't re-instantiate). This mirrors navigatorThumbnail's synthetic-image
    // approach but keeps the image resident and only requests the tiles the
    // current region needs.

    // Build the renderer config restricted to background layer(s) — the raw,
    // shader-neutral image. Uses the per-viewer namespaced id (open pipeline
    // namespaces shader ids; see shader-id-namespace.ts).
    function backgroundConfig(viewer) {
        const renderer = viewer?.drawer?.renderer;
        if (!renderer?.getShaderLayerConfig) return null;
        const ns = viewer.__shaderNamespace || '';
        const backgrounds = global.APPLICATION_CONTEXT?.config?.background || [];
        const out = {};
        for (const bg of backgrounds) {
            const id = bg?.id;
            if (typeof id !== 'string' || !id.length) continue;
            const cfg = renderer.getShaderLayerConfig(ns + id) || renderer.getShaderLayerConfig(id);
            if (cfg) out[cfg.id ?? (ns + id)] = { ...cfg };
        }
        return Object.keys(out).length ? out : null;
    }

    // Build the renderer config for the FULL visible composite — every visible
    // layer (background image + visualization overlays) exactly as displayed,
    // post-shader. This is the honest "measure what I see": for a pseudo-
    // coloured single-data slide the colour lives in a visualization shader, so
    // background-only sampling would read black; for H&E the background carries
    // the image. Including all layers covers both.
    function renderedConfig(viewer) {
        const renderer = viewer?.drawer?.renderer;
        if (!renderer?.getShaderLayerOrder) return null;
        const order = renderer.getShaderLayerOrder() || [];
        const out = {};
        for (const id of order) {
            const cfg = renderer.getShaderLayerConfig(id);
            if (!cfg || cfg.error) continue;
            if (cfg.visible === 0 || cfg.visible === false) continue;
            out[id] = { ...cfg };
        }
        return Object.keys(out).length ? out : null;
    }

    function getStandaloneDrawer(viewer) {
        const OSD = global.OpenSeadragon;
        if (typeof OSD?.makeStandaloneFlexDrawer !== 'function') return null;
        const drawer = (viewer.__ofscreenRender = viewer.__ofscreenRender || OSD.makeStandaloneFlexDrawer(viewer));
        // Dev-only render capture; no-op unless the debug window is open.
        APPLICATION_CONTEXT.renderDebug?.registerDrawer?.(drawer, {
            label: 'raster-sampler', viewer, kind: 'offscreen'
        });
        return drawer;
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
     * Deterministically render a slide-pixel region off-screen and read it
     * back as RGBA, independent of the current viewport zoom/pan. The region
     * is fully covered whether or not it is currently on screen.
     *
     * @param {object} viewer OpenSeadragon viewer that owns the region.
     * @param {{x,y,width,height}} bboxImagePx slide-pixel bbox to sample.
     * @param {object} opts
     * @param {number} [opts.downscale] slide-px per output-px (≥1). Chosen by
     *        the engine from a target µm/px so results are resolution-stable.
     * @param {number} [opts.maxPixels] hard cap on output pixels.
     * @param {'background-raw'|'rendered'} [opts.source] which layer stack to
     *        read. `background-raw` (default) is the calibration-stable stain
     *        image; `rendered` is the post-shader overlay the user sees.
     * @param {'reference'|'global'} [opts.space] what `bboxImagePx` is in.
     *        `reference` (default): the referenced image's own pixels (the fabric
     *        engine's canvas). `global`: the slide's global pixels (annotations-gl),
     *        placed through the region holding the box (`viewer.regionFrames`).
     * @param {AbortSignal} [opts.signal]
     * @returns {Promise<{rgba:Uint8ClampedArray,width,height,downscale,source}|
     *                    {rgba:null,reason:string}>}
     */
    /**
     * The viewport rectangle a bbox is rendered from. The render is axis-aligned
     * (`rotation: 0`), so a box seen through a rotated or mirrored region would come
     * back turned against the annotation's mask: refused rather than measured wrong.
     */
    function viewportBoxOf(viewer, image, bbox, space) {
        if (space === 'global') {
            const frames = viewer.regionFrames;
            if (!frames?.frameFor) return { reason: 'no-image' };
            const box = { minX: bbox.x, minY: bbox.y, maxX: bbox.x + bbox.width, maxY: bbox.y + bbox.height };
            const frame = frames.frameFor(box);
            if (!frame) return { reason: 'not-on-region' };
            // Only the region's own transform counts: the render works in viewport
            // coordinates, so the viewport's rotation or flip (in `frames.matrix`) does not.
            const ti = frame.tiledImage;
            const rot = (((typeof ti?.getRotation === 'function' ? ti.getRotation(true) : 0) || 0) % 360 + 360) % 360;
            const flip = typeof ti?.getFlip === 'function' ? ti.getFlip() === true : frame.flip === true;
            if (Math.min(rot, 360 - rot) > 1e-9 || flip) return { reason: 'rotated-region' };
            return frames.boxToViewport(box) || { reason: 'degenerate-bounds' };
        }
        const tl = image.imageToViewportCoordinates(bbox.x, bbox.y);
        const br = image.imageToViewportCoordinates(bbox.x + bbox.width, bbox.y + bbox.height);
        return {
            x: Math.min(tl.x, br.x), y: Math.min(tl.y, br.y),
            width: Math.abs(br.x - tl.x), height: Math.abs(br.y - tl.y),
        };
    }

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

        let w = Math.max(1, Math.round(bboxImagePx.width / downscale));
        let h = Math.max(1, Math.round(bboxImagePx.height / downscale));
        if (w * h > maxPixels) {
            // Shrink isotropically to fit the cap; the engine records the
            // effective downscale so physical-unit conversion stays honest.
            const s = Math.sqrt((w * h) / maxPixels);
            w = Math.max(1, Math.round(w / s));
            h = Math.max(1, Math.round(h / s));
        }
        const effectiveDownscale = bboxImagePx.width / w;

        const drawer = getStandaloneDrawer(viewer);
        if (!drawer) return { rgba: null, reason: 'no-drawer' };

        const config = source === 'rendered' ? renderedConfig(viewer) : backgroundConfig(viewer);
        if (!config) return { rgba: null, reason: source === 'rendered' ? 'no-visualization' : 'no-background' };

        // Image-space bbox → viewport-space bounds. The standalone drawer takes
        // an explicit view; bounds in viewport coords, zoom = 1 / bounds.width
        // renders the region to fill the output canvas.
        const OSD = global.OpenSeadragon;
        const placed = viewportBoxOf(viewer, image, bboxImagePx, opts.space);
        if (placed.reason) return { rgba: null, reason: placed.reason };
        const { x: bx, y: by, width: bw, height: bh } = placed;
        if (!(bw > 0) || !(bh > 0)) return { rgba: null, reason: 'degenerate-bounds' };

        const bounds = new OSD.Rect(bx, by, bw, bh);
        const view = {
            bounds,
            center: new OSD.Point(bx + bw / 2, by + bh / 2),
            rotation: 0,
            zoom: 1.0 / bw,
        };

        // Ensure the live world items have their tiles for this region+level
        // requested, then render. We drive `update` on the referenced image and
        // wait briefly for the covering tiles at the target level to arrive.
        try {
            await ensureRegionTiles(viewer, image, bounds, view.zoom, opts.signal);
        } catch (e) {
            if (e && e.name === 'AbortError') return { rgba: null, reason: 'aborted' };
            // fall through — render with whatever is loaded; partial is flagged
        }

        const renderer = drawer.renderer;
        const gl = renderer?.gl;
        if (!gl) return { rgba: null, reason: 'no-gl' };

        // `drawWithConfiguration` reports the completeness of the frame it produced
        // through `options.status`. Reading the pixels without consulting it is what
        // produced the worst failure this module had: measure region A, then region
        // B, and B came back holding A's pixels — the same count, the same two
        // values, entirely plausible and entirely wrong. Both bad reads carried
        // `fullyLoaded: false`; the correct one carried `true`. So the signal was
        // always there, and only the caller was missing.
        const drawOnce = async () => {
            const status = {};
            // Off-screen canvas is not auto-cleared between draws; transparent
            // areas would otherwise leak the previous frame (same fix as
            // viewport-segmentation.js / magic-wand.js). Dropping the cached
            // first-pass forces a re-steal of the live viewer's textures.
            renderer.__firstPassResult = null;
            gl.clear(gl.COLOR_BUFFER_BIT);
            // `waitFullLoad`: an off-screen region has no next frame to refine in,
            // so the pass itself must wait for the tiles it schedules. Without it
            // the retry loop below only ever saw what happened to be resident.
            await drawer.drawWithConfiguration(viewer.world._items, config, view, { x: w, y: h },
                { status, waitFullLoad: true, loadTimeoutMs: 5000 });
            const buf = new Uint8Array(w * h * 4);
            gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
            gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
            return { buf, status };
        };

        /** A frame is usable only when it is complete AND something was painted. */
        const usable = (attempt) => attempt.status.fullyLoaded && hasCoverage(attempt.buf);

        let attempt;
        try {
            attempt = await drawOnce();
            // A cold drawer needs a frame boundary to settle; retrying in a tight
            // loop does not help, which is why this waits between tries.
            for (let i = 0; i < DRAW_ATTEMPTS && !usable(attempt) && !opts.signal?.aborted; i++) {
                await new Promise((r) => (global.requestAnimationFrame || setTimeout)(r, 16));
                try { image.update?.(true); } catch (e) { /* best effort */ }
                attempt = await drawOnce();
            }
        } catch (e) {
            return { rgba: null, reason: (e && e.message) || 'render-failed' };
        }
        if (opts.signal?.aborted) return { rgba: null, reason: 'aborted' };
        // Refuse rather than measure a frame the renderer says is incomplete: a
        // wrong number here is indistinguishable from a right one.
        if (!attempt.status.fullyLoaded) {
            return { rgba: null, reason: attempt.status.stalled ? 'render-stalled' : 'not-fully-loaded' };
        }
        const data = attempt.buf;

        // GL origin is bottom-left; flip to top-left raster order so mask and
        // sample indices agree.
        const row = w * 4;
        const tmp = new Uint8Array(row);
        for (let t = 0, b = (h - 1) * row; t < b; t += row, b -= row) {
            tmp.set(data.subarray(t, t + row));
            data.copyWithin(t, b, b + row);
            data.set(tmp, b);
        }

        return {
            rgba: new Uint8ClampedArray(data.buffer),
            width: w,
            height: h,
            downscale: effectiveDownscale,
            source,
        };
    }

    // Request the tiles covering `bounds` at the level implied by `zoom` and
    // resolve once they have loaded (or after a short settle timeout, so a slow
    // tile never blocks a measurement indefinitely — partial coverage is
    // preferable to a hang and is surfaced to the user elsewhere).
    function ensureRegionTiles(viewer, image, bounds, zoom, signal) {
        return new Promise((resolve, reject) => {
            if (signal?.aborted) return reject(namedAbort());
            let settled = false;
            const finish = () => { if (!settled) { settled = true; cleanup(); resolve(); } };
            const onAbort = () => { if (!settled) { settled = true; cleanup(); reject(namedAbort()); } };
            const cleanup = () => {
                clearInterval(poll);
                clearTimeout(cap);
                signal?.removeEventListener?.('abort', onAbort);
            };
            signal?.addEventListener?.('abort', onAbort);

            // Nudge OSD to fetch tiles for the target resolution. `update(true)`
            // forces a tile pass; the live viewer keeps its own level, so we
            // request explicitly by drawing region bounds through the image.
            try { image._needsDraw = true; image.update?.(true); } catch (e) { /* best effort */ }

            // Poll fully-loaded state; give up after a cap.
            const poll = setInterval(() => {
                try { image.update?.(true); } catch (e) { /* ignore */ }
                if (isRegionLoaded(image)) finish();
            }, 60);
            const cap = setTimeout(finish, 1500);
        });
    }

    function isRegionLoaded(image) {
        // Conservative: OSD marks images fully loaded per-level lazily. We treat
        // "no tiles currently loading" as good enough; whenFullyLoaded is
        // whole-image and too strict for a sub-region.
        if (typeof image.getFullyLoaded === 'function') return image.getFullyLoaded();
        return true;
    }

    function namedAbort() {
        const e = new Error('aborted');
        e.name = 'AbortError';
        return e;
    }

    // Cheap "did the drawer paint anything?" probe — any non-trivial alpha.
    // Sampled sparsely (every 64th pixel) so it stays O(1)-ish on big frames.
    function hasCoverage(rgbaBytes) {
        for (let a = 3; a < rgbaBytes.length; a += 4 * 64) {
            if (rgbaBytes[a] > 8) return true;
        }
        return false;
    }

    NS.sampler = {
        projectChannel,
        sampleRegion,
        viewportBoxOf,
        imageMppPerPx,
        backgroundConfig,
        renderedConfig,
    };
})(typeof window !== 'undefined' ? window : globalThis);
