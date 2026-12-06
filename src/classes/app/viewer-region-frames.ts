/**
 * Region frames: where on the canvas a slide's GLOBAL pixel lands, split or not.
 *
 * The core can show one slide as several cropped regions — stacked in one viewer
 * (`overlaid`) or one per viewer (`sidebyside`), see `src/VIRTUAL_VIEWPORTS_SPLIT.md`.
 * Each region's tiled image is a `CroppedTileSource` whose own image coordinates are
 * region-LOCAL, positioned by its transform (offset, rotation, flip). Anything that
 * places content on the slide — annotations, measurements, overlays, a tool's
 * gesture — should not have to know that:
 *
 *  - **store** in the parent slide's global pixels (exactly what the un-split slide
 *    uses, so export needs no translation and a file opens in any mode);
 *  - **draw and interact** through a frame: {@link RegionFrames.matrix} maps global
 *    pixels to canvas CSS pixels for one region, {@link RegionFrames.frameAt} says
 *    which region a pointer is over;
 *  - **attribute** with {@link RegionFrames.attribute} — the ONE rule deciding which
 *    region an object belongs to (the one containing its box centre).
 *
 * Without a split there is a single frame (the referenced tiled image, offset 0, no
 * rectangle), so a consumer has one code path and pays nothing.
 *
 * Interaction should stay upright on SCREEN: a frame's matrix may rotate or mirror,
 * so a tool that drags an axis-aligned box builds it in screen space and maps the
 * corners back, instead of building it on the image axes.
 *
 * Reached as `viewer.regionFrames`. Raises `region-frames-changed` on the viewer
 * when the list changes (an item added or removed, a slide opened, a mode switch).
 */

export interface RegionRect { x: number; y: number; w: number; h: number; }

export interface RegionFrame {
    /** Position among the frames (world order, later = on top); -1 for the one frame of an un-split slide. */
    index: number;
    /** The parent slide's id when split, else null. */
    parentId: string | null;
    /** The region in parent pixels; null = the whole slide (not split). */
    rect: RegionRect | null;
    /** The OSD tiled image this frame draws. */
    tiledImage: any;
    /** Whether the region was drawn mirrored when listed (OSD flips pixels, not coordinates). */
    flip: boolean;
}

/** Affine `[a, b, c, d, e, f]`: `x' = a·x + c·y + e`, `y' = b·x + d·y + f`. */
export type Affine = [number, number, number, number, number, number];

export interface Point { x: number; y: number; }

/** A box in global image px. */
export interface Box { minX: number; minY: number; maxX: number; maxY: number; }

/** The `CroppedTileSource` coordinate API of a tiled image, when it shows a region. */
export function croppedSourceOf(tiledImage: any): any | null {
    const s = tiledImage?.source;
    try {
        return s && typeof s.getParentId === "function" && s.getParentId() ? s : null;
    } catch {
        return null;
    }
}

/** The frames of a viewer's world; see {@link RegionFrames.list}. */
export function framesOf(viewer: any): RegionFrame[] {
    const world = viewer?.world;
    const n = world?.getItemCount?.() ?? 0;
    const out: RegionFrame[] = [];
    for (let i = 0; i < n; i++) {
        const ti = world.getItemAt(i);
        const src = croppedSourceOf(ti);
        const r = src?.getRegionPx?.();
        if (!r || !(r.w > 0) || !(r.h > 0)) continue;
        const parentId = String(src.getParentId());
        // Regions of ONE parent: the core allows a single split background per session.
        if (out.length && out[0]!.parentId !== parentId) continue;
        out.push({
            index: out.length, parentId, rect: {x: r.x, y: r.y, w: r.w, h: r.h}, tiledImage: ti,
            flip: typeof ti.getFlip === "function" && ti.getFlip() === true,
        });
    }
    if (out.length) return out;
    const ti = viewer?.scalebar?.getReferencedTiledImage?.() || world?.getItemAt?.(0);
    return ti ? [{index: -1, parentId: null, rect: null, tiledImage: ti,
        flip: typeof ti.getFlip === "function" && ti.getFlip() === true}] : [];
}

/** Whether a global point lies in a frame's region (always, for the un-split frame). */
export function frameContains(frame: RegionFrame, p: Point): boolean {
    const r = frame.rect;
    return !r || (p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h);
}

/** Global → the frame's own (region-local) image pixels: a crop is a pure translation. */
export function toLocal(frame: RegionFrame, p: Point): Point {
    return frame.rect ? {x: p.x - frame.rect.x, y: p.y - frame.rect.y} : {x: p.x, y: p.y};
}

/** The frame's own (region-local) image pixels → global. */
export function toGlobal(frame: RegionFrame, p: Point): Point {
    return frame.rect ? {x: p.x + frame.rect.x, y: p.y + frame.rect.y} : {x: p.x, y: p.y};
}

/**
 * Global image px → viewer CSS px of one frame. Rotation (viewport and the
 * region's own) comes from OSD; flips do not — OSD mirrors pixels when drawing,
 * not in its coordinate conversion — so both are applied here: the tiled image's
 * flip as the image-local mirror the drawer uses, the viewport's flip as a mirror
 * of the whole canvas about its centre.
 *
 * The screen side is raw canvas CSS px — what a DOM offset or a `canvas-press`
 * position gives. OSD's `canvas-click` position is already mirrored under a
 * viewport flip (vendored OSD quirk, see UPSTREAM.md); un-mirror it first.
 */
export function frameMatrix(viewer: any, frame: RegionFrame): Affine | null {
    const ti = frame.tiledImage;
    const OSD = (globalThis as any).OpenSeadragon;
    const vp = viewer?.viewport;
    if (!ti || !OSD || !vp) return null;
    const w = ti.source?.dimensions?.x ?? 0;
    // Read live: a flip can be toggled without the world changing.
    const flip = typeof ti.getFlip === "function" ? ti.getFlip() === true : frame.flip;
    const px = (x: number, y: number) => {
        const l = toLocal(frame, {x, y});
        if (flip) l.x = w - l.x;
        return vp.pixelFromPoint(ti.imageToViewportCoordinates(new OSD.Point(l.x, l.y)), true);
    };
    // Sample at the frame's own size: 1-px steps lose digits when zoomed far out.
    const r = frame.rect;
    const W = (r ? r.w : w) || 1, H = (r ? r.h : ti.source?.dimensions?.y) || 1;
    const x0 = r ? r.x : 0, y0 = r ? r.y : 0;
    const o = px(x0, y0), bx = px(x0 + W, y0), by = px(x0, y0 + H);
    const a = (bx.x - o.x) / W, b = (bx.y - o.y) / W, c = (by.x - o.x) / H, d = (by.y - o.y) / H;
    const m: Affine = [a, b, c, d, o.x - a * x0 - c * y0, o.y - b * x0 - d * y0];
    if (typeof vp.getFlip === "function" && vp.getFlip() === true) {
        const cw = vp.getContainerSize?.()?.x ?? 0;
        m[0] = -m[0]; m[2] = -m[2]; m[4] = cw - m[4];
    }
    return m.every(Number.isFinite) ? m : null;
}

/** Inverse of an affine at one point; null when it is singular. */
export function invertPoint(m: readonly number[], x: number, y: number): Point | null {
    const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = m;
    const det = a * d - b * c;
    if (!det) return null;
    const X = x - e, Y = y - f;
    return {x: (d * X - c * Y) / det, y: (-b * X + a * Y) / det};
}

/**
 * Which frame an object belongs to: the one whose region contains the centre of
 * its global box. -1 when no region does (and for an un-split slide).
 */
export function attributeBox(frames: readonly RegionFrame[], minX: number, minY: number, maxX: number, maxY: number): number {
    const p = {x: (minX + maxX) / 2, y: (minY + maxY) / 2};
    for (const f of frames) if (f.rect && frameContains(f, p)) return f.index;
    return -1;
}

/** Topmost frame under a screen point, given each frame's matrix, with the global point there. */
export function frameAtScreen(frames: readonly RegionFrame[], matrices: readonly (readonly number[] | null)[],
                              x: number, y: number): {frame: RegionFrame; global: Point} | null {
    for (let i = frames.length - 1; i >= 0; i--) {
        const m = matrices[i], frame = frames[i]!;
        const p = m && invertPoint(m, x, y);
        if (p && frameContains(frame, p)) return {frame, global: p};
    }
    return null;
}

/**
 * Split items by frame ({@link attributeBox} over `boxOf`): one list per frame
 * index, items no region holds under `-1`. What a `sidebyside` region viewer
 * takes of the parent's shared payload.
 */
export function partitionByFrame<T>(frames: readonly RegionFrame[], items: Iterable<T>,
                                    boxOf: (item: T) => {minX: number; minY: number; maxX: number; maxY: number} | null): Map<number, T[]> {
    const out = new Map<number, T[]>();
    for (const it of items) {
        const b = boxOf(it);
        const k = b ? attributeBox(frames, b.minX, b.minY, b.maxX, b.maxY) : -1;
        let list = out.get(k);
        if (!list) out.set(k, list = []);
        list.push(it);
    }
    return out;
}

/** Per-viewer region frames, `viewer.regionFrames`. */
export class RegionFrames {
    private readonly _viewer: any;
    private _frames: RegionFrame[] | null = null;
    private _key = "";

    constructor(viewer: any) {
        this._viewer = viewer;
        const changed = () => this._refresh();
        viewer?.addHandler?.("open", changed);
        viewer?.world?.addHandler?.("add-item", changed);
        viewer?.world?.addHandler?.("remove-item", changed);
    }

    /**
     * The frames, in world order. One frame (index -1, no rect) when the slide is
     * not split. Read fresh — a handful of world items — so a region whose crop
     * arrives late is seen without waiting for an event; cheap enough per frame.
     */
    list(): readonly RegionFrame[] {
        return framesOf(this._viewer);
    }

    /**
     * The parent slide's id when the viewer shows regions of it — also before a
     * region's crop is known (then {@link list} does not have it yet) — else null.
     */
    parentId(): string | null {
        const world = this._viewer?.world;
        for (let i = 0, n = world?.getItemCount?.() ?? 0; i < n; i++) {
            const src = croppedSourceOf(world.getItemAt(i));
            if (src) return String(src.getParentId());
        }
        return null;
    }

    /** Whether the viewer shows a split slide. */
    isSplit(): boolean {
        const f = this.list();
        return f.length > 0 && f[0]!.rect !== null;
    }

    /** The parent slide's global size (the un-split image size) — what stored coordinates span. */
    globalSize(): {width: number; height: number} | null {
        const f = this.list()[0];
        if (!f) return null;
        const src = f.tiledImage?.source;
        const d = f.rect ? croppedSourceOf(f.tiledImage)?.getParentDimensions?.() : src?.dimensions;
        return d && d.x > 0 && d.y > 0 ? {width: d.x, height: d.y} : null;
    }

    /** The frame of a given index (`-1` = the un-split frame). */
    get(index: number): RegionFrame | null {
        return this.list().find(f => f.index === index) ?? null;
    }

    /** Global image px → viewer CSS px for one frame (offset, rotation, flip, viewport). */
    matrix(frame: RegionFrame): Affine | null {
        return frameMatrix(this._viewer, frame);
    }

    toGlobal(frame: RegionFrame, local: Point): Point { return toGlobal(frame, local); }

    toLocal(frame: RegionFrame, global: Point): Point { return toLocal(frame, global); }

    /** Topmost frame under a viewer CSS-pixel point, with the global image point there. */
    frameAt(screen: Point): {frame: RegionFrame; global: Point} | null {
        const frames = this.list();
        return frameAtScreen(frames, frames.map(f => this.matrix(f)), screen.x, screen.y);
    }

    /** Which frame a global box belongs to (centre containment); -1 when none or not split. */
    attribute(box: {minX: number; minY: number; maxX: number; maxY: number}): number {
        return attributeBox(this.list(), box.minX, box.minY, box.maxX, box.maxY);
    }

    /**
     * The frame a global box is placed through: the region holding its centre, or
     * the one frame of an un-split slide. Null on a split slide when no region does.
     */
    frameFor(box: Box): RegionFrame | null {
        const frames = this.list();
        if (!frames.length) return null;
        if (frames[0]!.rect === null) return frames[0]!;
        const i = attributeBox(frames, box.minX, box.minY, box.maxX, box.maxY);
        return frames.find(f => f.index === i) ?? null;
    }

    /** Global image px → viewer CSS px, through `frame` or the one holding the point. */
    globalToScreen(p: Point, frame?: RegionFrame | null): Point | null {
        const f = frame ?? this.frameFor({minX: p.x, minY: p.y, maxX: p.x, maxY: p.y});
        const m = f && this.matrix(f);
        return m ? {x: m[0] * p.x + m[2] * p.y + m[4], y: m[1] * p.x + m[3] * p.y + m[5]} : null;
    }

    /** Viewer CSS px → global image px, through `frame` or the topmost region under the point. */
    screenToGlobal(pt: Point, frame?: RegionFrame | null): Point | null {
        if (!frame) return this.frameAt(pt)?.global ?? null;
        const m = this.matrix(frame);
        return m ? invertPoint(m, pt.x, pt.y) : null;
    }

    /** Global image px → OSD viewport coordinates, through `frame` or the one holding the point. */
    globalToViewport(p: Point, frame?: RegionFrame | null): Point | null {
        const s = this.globalToScreen(p, frame);
        const OSD = (globalThis as any).OpenSeadragon;
        const vp = this._viewer?.viewport;
        if (!s || !OSD || !vp) return null;
        // `matrix` mirrors the canvas for a viewport flip; OSD's `pointFromPixel` does not
        // un-mirror it (flips are pixels, not coordinates): undo it, or the point lands mirrored.
        const x = typeof vp.getFlip === "function" && vp.getFlip() === true ? (vp.getContainerSize?.()?.x ?? 0) - s.x : s.x;
        const v = vp.pointFromPixel(new OSD.Point(x, s.y), true);
        return {x: v.x, y: v.y};
    }

    /**
     * A global box as an OSD viewport rectangle `{x, y, width, height}` — the box of
     * its four corners, through the region that holds it (rotation and flip included).
     * Null when no region holds it.
     */
    boxToViewport(box: Box): {x: number; y: number; width: number; height: number} | null {
        const f = this.frameFor(box);
        if (!f) return null;
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const [x, y] of [[box.minX, box.minY], [box.maxX, box.minY], [box.maxX, box.maxY], [box.minX, box.maxY]] as const) {
            const v = this.globalToViewport({x, y}, f);
            if (!v) return null;
            x0 = Math.min(x0, v.x); x1 = Math.max(x1, v.x);
            y0 = Math.min(y0, v.y); y1 = Math.max(y1, v.y);
        }
        return {x: x0, y: y0, width: x1 - x0, height: y1 - y0};
    }

    /**
     * What the viewer shows, as a global box `{x, y, width, height}` (the box of the
     * viewport's four corners), through `frame` or the region under the viewport's
     * centre (else the first). Null when nothing maps.
     */
    viewportBounds(frame?: RegionFrame | null): {x: number; y: number; width: number; height: number} | null {
        const vp = this._viewer?.viewport;
        const OSD = (globalThis as any).OpenSeadragon;
        if (!vp?.getBounds || !OSD) return null;
        // A rotated viewport's bounds are a rotated rect (`degrees`): take its own corners.
        const b = vp.getBounds(true);
        const corners: Point[] = typeof b.getTopLeft === "function"
            ? [b.getTopLeft(), b.getTopRight(), b.getBottomRight(), b.getBottomLeft()]
            : [{x: b.x, y: b.y}, {x: b.x + b.width, y: b.y}, {x: b.x + b.width, y: b.y + b.height}, {x: b.x, y: b.y + b.height}];
        const px = (p: Point) => vp.pixelFromPoint(new OSD.Point(p.x, p.y), true);
        const mid = {x: (corners[0]!.x + corners[2]!.x) / 2, y: (corners[0]!.y + corners[2]!.y) / 2};
        const f = frame ?? this.frameAt(px(mid))?.frame ?? this.list()[0];
        if (!f) return null;
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const c of corners) {
            const g = this.screenToGlobal(px(c), f);
            if (!g) return null;
            x0 = Math.min(x0, g.x); x1 = Math.max(x1, g.x);
            y0 = Math.min(y0, g.y); y1 = Math.max(y1, g.y);
        }
        return {x: x0, y: y0, width: x1 - x0, height: y1 - y0};
    }

    /**
     * A global region as the core region render takes it
     * (`visualization.renderRegionPixels`): the pixels of ONE world item. The item is
     * the frame holding the box centre; the region is cropped to it and, for a
     * mirrored region, mirrored. Null when no region holds the box.
     */
    renderTarget(box: Box): {refIndex: number; region: {x: number; y: number; width: number; height: number}} | null {
        const f = this.frameFor(box);
        if (!f) return null;
        const world = this._viewer?.world;
        let refIndex = -1;
        for (let i = 0, n = world?.getItemCount?.() ?? 0; i < n; i++) if (world.getItemAt(i) === f.tiledImage) { refIndex = i; break; }
        if (refIndex < 0) return null;
        const w = box.maxX - box.minX, h = box.maxY - box.minY;
        const l = toLocal(f, {x: box.minX, y: box.minY});
        const flip = typeof f.tiledImage?.getFlip === "function" ? f.tiledImage.getFlip() === true : f.flip;
        if (flip) l.x = (f.tiledImage?.source?.dimensions?.x ?? 0) - l.x - w;
        return {refIndex, region: {x: l.x, y: l.y, width: w, height: h}};
    }

    /** Group items by the frame they belong to; see {@link partitionByFrame}. */
    partition<T>(items: Iterable<T>, boxOf: (item: T) => {minX: number; minY: number; maxX: number; maxY: number} | null): Map<number, T[]> {
        return partitionByFrame(this.list(), items, boxOf);
    }

    /** Recompute now (the world changed) and announce it when the frames differ. */
    private _refresh() {
        const before = this._frames;
        const frames = this._frames = framesOf(this._viewer);
        const key = frames.map(f => `${f.parentId}:${f.rect ? `${f.rect.x},${f.rect.y},${f.rect.w},${f.rect.h}` : "*"}`).join("|");
        const same = key === this._key && !!before && before.length === frames.length
            && before.every((f, i) => f.tiledImage === frames[i]?.tiledImage);
        this._key = key;
        if (!same) this._viewer?.raiseEvent?.("region-frames-changed", {frames});
    }
}
