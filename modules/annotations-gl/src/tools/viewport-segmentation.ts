/**
 * Viewport segmentation: turn what the visualization layers paint in the
 * current view into annotations. Hovering over a painted area previews the
 * outlines of everything painted in the viewport; a click accepts them.
 *
 * The outlines do not depend on where the cursor is — every pixel the overlays
 * paint is part of the mask — so they are computed once per view and only
 * shown or hidden as the pointer enters and leaves the painted area.
 */
import {Tool} from "../tools";
import type {Pt, ToolHost} from "../tools";
import type {ToolDescriptor} from "../tool-registry";
import type {ScreenView} from "../overlay";
import {toImage, toScreen} from "../overlay";
import {groupEvenOdd} from "../geometry";
import {Shape} from "../types";
import {alphaMask, coversFrame, maskOutlines} from "./raster";
import {traceMask} from "../brush";

const OWNER = "viewport-segmentation";
/** Longest side of the analysed frame, in pixels. */
const MAX_SIDE = 1400;
/** Alpha above which a pixel counts as painted. */
const ALPHA = 10;

interface Pass {
    key: string;
    view: ScreenView;
    data: Uint8ClampedArray;
    width: number;
    height: number;
    /** Preview records of this view; empty when nothing usable was found. */
    records: {type: number; rings: number[][]}[];
    /** Why there are none: nothing painted, or the paint covers the whole view. */
    reason: "ok" | "empty" | "covers-viewport";
}

/** The overlays of a viewer that are visible: the shader layers above the slide's own. */
export function overlayShaderIds(viewer: any): string[] {
    const renderer = viewer?.drawer?.renderer;
    const order: string[] = renderer?.getShaderLayerOrder?.() || [];
    // The slide is told from the overlays by position: backgrounds come first.
    const split = (globalThis as any).UTILITIES?.getBackgroundShaderSplitIndex?.(viewer);
    if (!Number.isInteger(split)) return [];
    return order.slice(split > 0 ? split : 0).filter(id => {
        const cfg = renderer.getShaderLayerConfig?.(id);
        return cfg && !cfg.error && cfg.visible !== 0 && cfg.visible !== false;
    });
}

/**
 * The painted areas of a frame as preview records in image space. Outlines
 * that run along all four edges of the frame are dropped: they are the
 * viewport, not a structure in it.
 */
export function segmentFrame(frame: {data: ArrayLike<number>; width: number; height: number}, toImagePoint: (gx: number, gy: number) => [number, number]):
    {records: {type: number; rings: number[][]}[]; reason: Pass["reason"]} {
    const mask = alphaMask(frame, ALPHA);
    if (!mask.bounds) return {records: [], reason: "empty"};
    const grid = {w: frame.width, h: frame.height, data: mask.data};
    // Judged on the raw grid outlines, before they are mapped away from the frame's edges.
    const covering = traceMask(grid).some(ring => coversFrame(ring, frame.width, frame.height));
    if (covering) return {records: [], reason: "covers-viewport"};
    const rings = maskOutlines(grid, toImagePoint, 1);
    const records = groupEvenOdd(rings).map(g => {
        const own = [rings[g.outer], ...g.holes.map(h => rings[h])];
        return {type: own.length === 1 ? Shape.POLYGON : Shape.MULTIPOLYGON, rings: own};
    });
    return {records, reason: records.length ? "ok" : "empty"};
}

export class ViewportSegmentationTool extends Tool {
    readonly id = "viewport-segmentation";
    private _pass: Pass | null = null;
    private _reading = false;
    private _seq = 0;
    private _shown = false;

    constructor(host: ToolHost, private readonly options: {epoch: number}) {
        super(host);
    }

    private _key(v: ScreenView, ids: string[]): string {
        return `${v.m.join(",")}|${v.cssW}x${v.cssH}|${ids.join(",")}|${this.options.epoch}`;
    }

    private _show(records: Pass["records"] | null) {
        this._shown = !!records?.length;
        this.host.setPreview(OWNER, records && records.length ? records : null);
    }

    /** The outlines of the current view, computed once per view. Null while a read is under way or it failed. */
    private async _ensurePass(): Promise<Pass | null> {
        const view = this.host.view();
        const ids = overlayShaderIds(this.host.viewer);
        if (!view || !ids.length) return null;
        const key = this._key(view, ids);
        if (this._pass?.key === key) return this._pass;
        if (this._reading) return null;
        this._reading = true;
        const seq = ++this._seq;
        try {
            const scale = Math.min(1, MAX_SIDE / Math.max(view.cssW, view.cssH));
            const width = Math.max(1, Math.round(view.cssW * scale)), height = Math.max(1, Math.round(view.cssH * scale));
            const out = await this.host.readViewport({layers: "visualization", transparent: true, width, height, maxPixels: width * height});
            if (seq !== this._seq) return null;
            const sx = view.cssW / out.width, sy = view.cssH / out.height;
            const result = segmentFrame(out, (gx, gy) => toImage(view, gx * sx, gy * sy));
            this._pass = {key, view, data: out.data, width: out.width, height: out.height, ...result};
            return this._pass;
        } catch {
            return null;
        } finally {
            this._reading = false;
        }
    }

    private _painted(pass: Pass, p: Pt): boolean {
        const [cx, cy] = toScreen(pass.view, p.x, p.y);
        const x = Math.floor(cx * pass.width / pass.view.cssW), y = Math.floor(cy * pass.height / pass.view.cssH);
        if (x < 0 || y < 0 || x >= pass.width || y >= pass.height) return false;
        return pass.data[(y * pass.width + x) * 4 + 3] > ALPHA;
    }

    onMove(p: Pt | null): void {
        if (!p) { this._show(null); return; }
        this._ensurePass().then(pass => {
            // The view moved on or the tool was left while the frame was read.
            if (!pass || pass.key !== this._pass?.key) return;
            this._show(this._painted(pass, p) ? pass.records : null);
        });
    }

    onClick(_p: Pt): boolean {
        if (this._shown) {
            const records = this._pass?.records ?? [];
            this._show(null);
            // The outlines become annotations of the active class, in one undo step.
            this.host.setPreview(OWNER, records);
            this.host.promotePreview(OWNER);
            this._pass = null;
            return true;
        }
        this.host.notify(!overlayShaderIds(this.host.viewer).length ? this.host.t("tools.segmentation.noOverlays")
            : this._pass?.reason === "covers-viewport" ? this.host.t("tools.segmentation.coversViewport")
                : this.host.t("tools.segmentation.empty"));
        return true;
    }

    onDoubleClick(): boolean { return true; }

    onDeactivate(): void {
        this.cancel();
    }

    cancel(): void {
        this._seq++;
        this._pass = null;
        this._show(null);
    }
}

export function viewportSegmentationTool(ns: string, options: {epoch: number}): ToolDescriptor {
    return {
        id: "viewport-segmentation",
        icon: "ph-bounding-box",
        titleKey: `${ns}:tools.segmentation.title`,
        hintKey: `${ns}:tools.segmentation.hint`,
        order: 130,
        create: host => new ViewportSegmentationTool(host, options),
    };
}
