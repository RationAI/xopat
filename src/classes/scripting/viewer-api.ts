import type {ScriptApiMetadata} from "./abstract-types";
import type {
    ViewerCaptureRegionOptions,
    ViewerMagnificationInfo,
    ViewerMetadata,
    ViewerPlaneInfo,
    ViewerRegionCapture,
    ViewerScriptApi,
    ViewerViewportInfo,
    ViewerZoomTarget
} from "./viewer-api.scripts";

import {XOpatScriptingApi} from "./abstract-api";
import {fetchDtsCached} from "./dts-fetch";
import {croppedSourceOf} from "../app/viewer-region-frames";


// todo consider providing this as a real base class so people can reuse this, or support dependency between namespaces
export class XOpatViewerScriptApi extends XOpatScriptingApi implements ViewerScriptApi {

    static ScriptApiMetadata: ScriptApiMetadata<XOpatViewerScriptApi> = {
        dtypesSource: {
            kind: "resolve",
            value: () => fetchDtsCached(APPLICATION_CONTEXT.url + "src/classes/scripting/viewer-api.scripts.d.ts")
        },
        assistant: {
            // Small and used constantly: documenting it in full avoids a failed-call round trip.
            promptTier: "full",
            examples: [
                "To read metadata from the active viewer: `const metadata = await viewer.getMetadata(); return metadata;`",
                "To look at a part of the slide without moving the user's view: `const m = await viewer.getMetadata(); return await viewer.captureRegion({ region: { x: 0, y: 0, width: m.width, height: m.height }, targetPixels: 400000 });`",
            ],
            framing: `### Looking is not navigating
- \`viewer.focusOn\`, \`focusOnImage\`, \`setMagnification\`, \`frameImageRegion\`, \`setZDepth\` and \`stepZDepth\` change what the USER sees. Use them when the user asked to go somewhere or to show them a result — never to inspect a place for yourself.
- To see any part of a slide yourself, call \`viewer.captureRegion({ region, magnification | targetPixels })\` and return its result: it renders off-screen, the image reaches you on the next step, and the user's view does not move. It shows the scan WITHOUT overlays by default, so nothing ever has to be hidden, dimmed or removed to see the tissue.
- Pixel statistics you compute (mean colour, thresholds, object counts, variance) describe an image, not pathology. Never present them as findings. When no allowed namespace offers tissue analysis, look at the captured image and describe the visible morphology as a model-assisted read, or say in one sentence that no tissue-analysis capability is available in this session.`,
        },
    };

    constructor(namespace: string) {
        super(
            namespace,
            "Viewer Interface",
            "The namespace provides methods to interact with the viewer bound to the current script context - navigation, viewport geometry, coordinate conversions, screenshots, tiled images, and metadata. Usually the viewer must be first selected for this script context by application.setActiveViewer()."
        );
    }

    protected _getTiledImage(index = 0): OpenSeadragon.TiledImage {
        const viewer = this.activeViewer;
        const item = viewer.world?.getItemAt?.(index);
        if (!item) {
            throw new Error(`No tiled image found at index ${index}.`);
        }
        return item;
    }

    /**
     * If the tiled image is a virtual-region crop, return its source (which
     * exposes the region↔parent coordinate mapping); otherwise null. Scripted
     * image coordinates are reported in PARENT-GLOBAL pixels so the slide split
     * is transparent — a script reads/writes the un-split slide's coordinates
     * regardless of which region the viewer happens to show.
     */
    protected _croppedSourceOf(item: any): any {
        return croppedSourceOf(item);
    }

    /**
     * OSD image coordinates of an item → the slide's global pixels. Undoes the
     * flip (OSD mirrors pixels when drawing, not in its coordinate conversion)
     * and the crop, as `viewer.regionFrames` does for its matrices.
     */
    protected _itemToGlobal(item: any, p: { x: number; y: number }) {
        let x = p.x;
        if (typeof item?.getFlip === "function" && item.getFlip() === true) x = (item.source?.dimensions?.x ?? 0) - x;
        const cropped = this._croppedSourceOf(item);
        return cropped ? cropped.toParentImageCoordinates({ x, y: p.y }) : { x, y: p.y };
    }

    /** Inverse of {@link _itemToGlobal}: global pixels → the item's OSD image coordinates. */
    protected _globalToItem(item: any, p: { x: number; y: number }) {
        const cropped = this._croppedSourceOf(item);
        const local = cropped ? cropped.fromParentImageCoordinates({ x: p.x, y: p.y }) : { x: p.x, y: p.y };
        if (typeof item?.getFlip === "function" && item.getFlip() === true) local.x = (item.source?.dimensions?.x ?? 0) - local.x;
        return local;
    }

    protected _point(p: OpenSeadragon.Point | { x: number; y: number } | undefined | null) {
        return { x: p?.x ?? 0, y: p?.y ?? 0 };
    }

    protected _rect(r: OpenSeadragon.Rect | { x: number; y: number; width: number; height: number } | undefined | null) {
        return {
            x: r?.x ?? 0,
            y: r?.y ?? 0,
            width: r?.width ?? 0,
            height: r?.height ?? 0
        };
    }

    getViewport(): ViewerViewportInfo {
        const viewer = this.activeViewer;
        const center = viewer.viewport.getCenter();
        const zoom = viewer.viewport.getZoom();
        const bounds = viewer.viewport.getBounds();
        const containerSize = viewer.viewport.getContainerSize();

        // The magnification the USER sees on the scalebar (e.g. 17.3×), as
        // opposed to `zoom` which is the raw OpenSeadragon viewport zoom.
        const magnification = (viewer as any).scalebar?.getMagnification?.();

        return {
            x: center.x,
            y: center.y,
            zoom,
            magnification: magnification ?? null,
            rotation: viewer.viewport.getRotation?.() ?? 0,
            width: bounds.width,
            height: bounds.height,
            bounds: this._rect(bounds),
            containerSize: {
                width: containerSize?.x ?? 0,
                height: containerSize?.y ?? 0
            },
            plane: {
                z: (viewer as any).bridge?.getZ?.(),
                t: (viewer as any).bridge?.getT?.()
            }
        };
    }

    getMagnification(): ViewerMagnificationInfo {
        const viewer: any = this.activeViewer;
        const scalebar = viewer?.scalebar;
        const zoom = viewer.viewport.getZoom();

        // Read everything from the scalebar — it is the single source of truth
        // for what the user sees. Values are null when the image has no known
        // physical calibration / native magnification.
        const magnification = scalebar?.getMagnification?.();
        const micronsPerPixel = scalebar?.micronsPerPixel?.();
        const micronsPerScreenPixel = scalebar?.micronsPerScreenPixel?.();

        return {
            zoom,
            magnification: magnification ?? null,
            // Rendered exactly like the slider pips, so a quoted label can never
            // disagree with the on-screen one.
            magnificationLabel: scalebar?.formatMagnification?.(magnification) ?? null,
            nativeMagnification: (scalebar?.magnification || null) as number | null,
            micronsPerPixel: micronsPerPixel ?? null,
            micronsPerScreenPixel: micronsPerScreenPixel ?? null,
            // The exact text rendered on the on-screen scalebar bar, so scripts
            // can quote what the user literally sees.
            scalebarText: scalebar?.scalebarContainer?.textContent?.trim() || null
        };
    }

    getZStack() {
        const depth = (this.activeViewer as any)?.__depthController;
        return depth?.getRange?.() ?? null;
    }

    setZDepth(index: number): boolean {
        const depth = (this.activeViewer as any)?.__depthController;
        return depth?.setDepth?.(index) ?? false;
    }

    stepZDepth(delta: number): boolean {
        const depth = (this.activeViewer as any)?.__depthController;
        return depth?.step?.(delta) ?? false;
    }

    /**
     * Resolve a navigation zoom target to the raw OpenSeadragon viewport zoom.
     *
     * A bare number is OPTICAL MAGNIFICATION (`20` = 20×), because that is the only scale
     * anybody — user, scalebar, or model — actually reasons about. The raw viewport zoom is an
     * internal rendering value (`1` = the whole slide spans the container), so it is reachable
     * only by asking for it explicitly via `{ zoom }`.
     *
     * Conversion is the scalebar's, the same one the scroll controller uses, so scripted
     * navigation and interactive zooming land on identical values.
     */
    protected _resolveTargetZoom(target?: number | ViewerZoomTarget): number | undefined {
        if (target === undefined || target === null) return undefined;

        const magnification = typeof target === "number" ? target : target.magnification;
        if (typeof target === "object" && typeof target.zoom === "number") return target.zoom;
        if (typeof magnification !== "number" || !(magnification > 0)) return undefined;

        const scalebar = (this.activeViewer as any).scalebar;
        const zoom = scalebar?.viewportZoomForMagnification?.(magnification);
        if (typeof zoom !== "number" || !Number.isFinite(zoom)) {
            // Degrade closed: guessing a zoom here would silently land the user somewhere else
            // entirely, which is exactly the failure this API shape exists to prevent.
            throw new Error(
                "This slide has no known magnification calibration, so a magnification target cannot be " +
                "converted. Frame the region with frameImageRegion(...), or pass an explicit raw " +
                "OpenSeadragon zoom as { zoom: <number> }."
            );
        }
        return zoom;
    }

    focusOn(x: number, y: number, target?: number | ViewerZoomTarget, plane?: ViewerPlaneInfo): void {
        const viewer = this.activeViewer;
        const zoom = this._resolveTargetZoom(target);

        if (plane?.z !== undefined) {
            (viewer as any).bridge?.setZ?.(plane.z);
        }
        if (plane?.t !== undefined) {
            (viewer as any).bridge?.setT?.(plane.t);
        }

        viewer.viewport.panTo(new OpenSeadragon.Point(x, y));

        if (zoom !== undefined) {
            viewer.viewport.zoomTo(zoom);
        }

        viewer.viewport.applyConstraints();
    }

    focusOnImage(
        imageX: number,
        imageY: number,
        target?: number | ViewerZoomTarget,
        tiledImageIndex = 0,
        plane?: ViewerPlaneInfo
    ): void {
        // Image pixels → viewport coords (crop-aware), then reuse focusOn.
        const vp = this.imageToViewport(imageX, imageY, tiledImageIndex);
        this.focusOn(vp.x, vp.y, target, plane);
    }

    /**
     * Zoom to an optical magnification without panning — the write-side counterpart of
     * `getMagnification()`.
     */
    setMagnification(magnification: number): void {
        const viewer = this.activeViewer;
        const zoom = this._resolveTargetZoom(magnification);
        if (zoom === undefined) return;
        viewer.viewport.zoomTo(zoom);
        viewer.viewport.applyConstraints();
    }

    frameImageRegion(
        rect: { x: number; y: number; width: number; height: number },
        options?: { padding?: number; tiledImageIndex?: number }
    ): void {
        const viewer = this.activeViewer;
        const index = options?.tiledImageIndex ?? 0;

        // Convert the image-space rect via the crop-aware imageToViewport (corners),
        // which keeps virtual-region splits transparent, then fit the viewport to it.
        const tl = this.imageToViewport(rect.x, rect.y, index);
        const br = this.imageToViewport(rect.x + (rect.width || 0), rect.y + (rect.height || 0), index);

        let vx = Math.min(tl.x, br.x);
        let vy = Math.min(tl.y, br.y);
        let vw = Math.abs(br.x - tl.x);
        let vh = Math.abs(br.y - tl.y);

        if (!(vw > 0) || !(vh > 0)) {
            // Degenerate rect — just centre on it.
            this.focusOn(tl.x, tl.y);
            return;
        }

        const pad = Number.isFinite(options?.padding as number) ? Number(options!.padding) : 0.1;
        if (pad > 0) {
            vx -= vw * pad;
            vy -= vh * pad;
            vw *= 1 + 2 * pad;
            vh *= 1 + 2 * pad;
        }

        viewer.viewport.fitBounds(new OpenSeadragon.Rect(vx, vy, vw, vh));
        viewer.viewport.applyConstraints();
    }

    getMetadata(): ViewerMetadata {
        const viewer = this.activeViewer;
        const item: any = viewer.world.getItemAt(0);
        const contentSize = item?.getContentSize?.();

        // Calibration comes from the scalebar — the same source getMagnification()
        // and the on-screen bar read, fed from `background.microns` or the tile
        // source's own metadata. A virtual-region crop inherits the parent's
        // calibration, so the ratio holds for split viewers too. Width / height
        // are the PARENT's full dimensions so scripts see the un-split slide.
        const scalebar: any = (viewer as any).scalebar;
        const mppFrom = (ppm: unknown): number | null =>
            typeof ppm === "number" && Number.isFinite(ppm) && ppm > 0 ? 1e6 / ppm : null;
        const micronsPerPixel = mppFrom(scalebar?.pixelsPerMeter);
        const micronsPerPixelX = mppFrom(scalebar?.pixelsPerMeterX) ?? micronsPerPixel;
        const micronsPerPixelY = mppFrom(scalebar?.pixelsPerMeterY) ?? micronsPerPixel;

        const regionW = contentSize?.x ?? 0;
        const regionH = contentSize?.y ?? 0;

        const cropped = this._croppedSourceOf(item);
        const parentDims = cropped?.getParentDimensions?.();
        const width = parentDims?.x ?? regionW;
        const height = parentDims?.y ?? regionH;

        const channels = Array.isArray((viewer as any).channels)
            ? (viewer as any).channels.map((ch: any) => ({
                name: ch?.name,
                color: ch?.color
            }))
            : undefined;

        return {
            width,
            height,
            micronsPerPixelX,
            micronsPerPixelY,
            zSpacing: (viewer as any).bridge?.getZSpacing?.() ?? null,
            channels
        };
    }

    getTiledImages() {
        const viewer = this.activeViewer;
        const count = viewer.world?.getItemCount?.() ?? 0;
        const out = [];

        for (let i = 0; i < count; i++) {
            const item: any = viewer.world.getItemAt(i);
            const contentSize = item?.getContentSize?.();
            const viewportBounds = item?.getBounds?.();
            const clip = item?.getClip?.();

            // For a virtual-region crop, place contentBounds in PARENT-GLOBAL
            // coords (the crop's rect within the parent) so scripts see where
            // this cut sits in the un-split slide.
            const cropped = this._croppedSourceOf(item);
            let contentBounds = contentSize ? { x: 0, y: 0, width: contentSize.x, height: contentSize.y } : null;
            const regionPx = cropped?.getRegionPx?.();
            if (regionPx) contentBounds = { x: regionPx.x, y: regionPx.y, width: regionPx.w, height: regionPx.h };

            out.push({
                index: i,
                width: contentSize?.x ?? 0,
                height: contentSize?.y ?? 0,
                opacity: item?.getOpacity?.(),
                clip: clip ? this._rect(clip) : null,
                contentBounds,
                viewportBounds: viewportBounds ? this._rect(viewportBounds) : null
            });
        }

        return out;
    }

    windowToViewport(x: number, y: number) {
        const viewer = this.activeViewer;
        return this._point(viewer.viewport.pointFromPixel(new OpenSeadragon.Point(x, y)));
    }

    viewportToWindow(x: number, y: number) {
        const viewer = this.activeViewer;
        return this._point(viewer.viewport.pixelFromPoint(new OpenSeadragon.Point(x, y)));
    }

    viewportToImage(x: number, y: number, tiledImageIndex = 0) {
        const item: any = this._getTiledImage(tiledImageIndex);
        return this._point(this._itemToGlobal(item, item.viewportToImageCoordinates(new OpenSeadragon.Point(x, y))));
    }

    imageToViewport(x: number, y: number, tiledImageIndex = 0) {
        const item: any = this._getTiledImage(tiledImageIndex);
        const local = this._globalToItem(item, { x, y });
        return this._point(item.imageToViewportCoordinates(new OpenSeadragon.Point(local.x, local.y)));
    }

    windowToImage(x: number, y: number, tiledImageIndex = 0) {
        const viewer = this.activeViewer;
        const item: any = this._getTiledImage(tiledImageIndex);
        const vp = viewer.viewport.pointFromPixel(new OpenSeadragon.Point(x, y));
        return this._point(this._itemToGlobal(item, item.viewportToImageCoordinates(vp)));
    }

    imageToWindow(x: number, y: number, tiledImageIndex = 0) {
        const viewer = this.activeViewer;
        const item: any = this._getTiledImage(tiledImageIndex);
        const local = this._globalToItem(item, { x, y });
        const vp = item.imageToViewportCoordinates(new OpenSeadragon.Point(local.x, local.y));
        return this._point(viewer.viewport.pixelFromPoint(vp));
    }

    getViewportBoundsInImage(tiledImageIndex = 0) {
        const viewer = this.activeViewer;
        const item: any = this._getTiledImage(tiledImageIndex);
        const bounds = viewer.viewport.getBounds();

        // All four corners: under rotation or a flip the two named ones need not be the extremes.
        const corners = [bounds.getTopLeft(), bounds.getTopRight(), bounds.getBottomRight(), bounds.getBottomLeft()]
            .map((c: any) => this._itemToGlobal(item, item.viewportToImageCoordinates(c)));
        const xs = corners.map(c => c.x), ys = corners.map(c => c.y);
        const x0 = Math.min(...xs), y0 = Math.min(...ys);

        return {
            x: x0,
            y: y0,
            width: Math.max(...xs) - x0,
            height: Math.max(...ys) - y0
        };
    }

    async captureRegion(options: ViewerCaptureRegionOptions = {}): Promise<ViewerRegionCapture> {
        // One render path and one pixel-read consent: the visualization namespace owns both.
        // Bound to THIS invocation's context, so consent, viewer selection and sensitivity
        // policy are the caller's own rather than a synthetic in-process context's.
        const context = this._invocationContext;
        const visualization: any = context
            && (APPLICATION_CONTEXT as any).Scripting?.getApi?.("visualization")?.bindInvocationContext(context);
        if (!visualization?.renderRegionPngDetailed) {
            throw new Error("Region capture is unavailable: the visualization scripting API is not registered.");
        }

        const item: any = this._getTiledImage(0);
        const cropped = this._croppedSourceOf(item);
        const requested = options.region && options.region !== "viewport"
            ? this._rect(options.region)
            : this.getViewportBoundsInImage(0);

        // Scripts speak PARENT-GLOBAL pixels; the render wants the reference item's own.
        const toLocal = (x: number, y: number) => cropped ? cropped.fromParentImageCoordinates({ x, y }) : { x, y };
        const a = toLocal(requested.x, requested.y);
        const b = toLocal(requested.x + requested.width, requested.y + requested.height);
        const content = item.getContentSize();
        // Clamp to the image: a viewport routinely extends past the slide.
        const left = Math.max(0, Math.min(a.x, b.x));
        const top = Math.max(0, Math.min(a.y, b.y));
        const right = Math.min(content.x, Math.max(a.x, b.x));
        const bottom = Math.min(content.y, Math.max(a.y, b.y));
        if (!(right > left) || !(bottom > top)) {
            throw new Error("The requested region does not overlap the slide.");
        }

        const layers = options.layers === "active" ? "active" : "background";
        const detail = options.size || options.magnification !== undefined
            ? { size: options.size, magnification: options.magnification, targetPixels: options.targetPixels }
            : { targetPixels: options.targetPixels ?? 500_000 };
        const out = await visualization.renderRegionPngDetailed({
            region: { x: left, y: top, width: right - left, height: bottom - top },
            layers,
            ...detail,
            ...(Number.isFinite(options.timeoutMs as number) ? { timeoutMs: Number(options.timeoutMs) } : {}),
        });

        const toParent = (x: number, y: number) => cropped ? cropped.toParentImageCoordinates({ x, y }) : { x, y };
        const tl = toParent(left, top);
        const br = toParent(right, bottom);
        return {
            image: out.dataUrl,
            region: {
                x: Math.round(Math.min(tl.x, br.x)),
                y: Math.round(Math.min(tl.y, br.y)),
                width: Math.round(Math.abs(br.x - tl.x)),
                height: Math.round(Math.abs(br.y - tl.y)),
            },
            width: out.width,
            height: out.height,
            scale: out.scale,
            magnification: out.magnification,
            layers,
            isComplete: out.isComplete,
            stalled: out.stalled,
        };
    }

    async getViewportScreenshot(options?: {
        width?: number;
        height?: number;
        x?: number;
        y?: number;
        regionWidth?: number;
        regionHeight?: number;
    }): Promise<string> {
        const viewer: any = this.activeViewer;

        if (!viewer?.drawer?.canvas) {
            throw new Error("No viewport canvas is available.");
        }

        // Pixels leave the viewer for the caller (and so for the model that asked).
        await this.requirePixelReadConsent(viewer, $.t("scripting.consent.pixelReadViewportScreenshot"));

        const focus = (options?.regionWidth && options?.regionHeight)
            ? new OpenSeadragon.Rect(
                options?.x ?? 0,
                options?.y ?? 0,
                options.regionWidth,
                options.regionHeight
            )
            : undefined;

        const ctx = viewer.tools?.screenshot?.(
            false,
            {
                x: options?.width ?? viewer.drawer.canvas.width,
                y: options?.height ?? viewer.drawer.canvas.height
            },
            focus
        );

        const canvas = ctx?.canvas;
        if (!canvas || typeof canvas.toDataURL !== "function") {
            throw new Error("Failed to create viewport screenshot.");
        }

        return canvas.toDataURL("image/png");
    }
}