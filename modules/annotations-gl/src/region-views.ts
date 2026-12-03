/**
 * Split slides (core "virtual regions", see `src/VIRTUAL_VIEWPORTS_SPLIT.md`).
 *
 * The annotation store never sees region-local coordinates: everything is kept
 * in the parent slide's GLOBAL pixels, exactly as on the un-split slide, and a
 * region is only a view onto that space. Which regions there are, how global
 * pixels reach the screen through each (crop origin, region transform, flip),
 * which region a pointer is over and which one an annotation belongs to are all
 * the core's answers — `viewer.regionFrames`
 * (`src/classes/app/viewer-region-frames.ts`). This file only adapts them to the
 * engine's conventions: `Bounds` rectangles and {@link NO_REGION} for "none".
 *
 * Without a split there is exactly one view (no offset, no rectangle) and
 * nothing here costs anything.
 */
import type {Bounds} from "./types";
import type {Pt} from "./tools";
import {NO_REGION} from "./gl/renderer";

/** A core region frame (`viewer.regionFrames.list()`), as far as this engine reads it. */
interface CoreFrame {
    index: number;
    parentId: string | null;
    rect: {x: number; y: number; w: number; h: number} | null;
    tiledImage: any;
}

export interface RegionView {
    /** The core frame this view is. */
    frame: CoreFrame;
    /** The OSD tiled image this view draws over. */
    ti: any;
    /** The region in parent pixels; null = unbounded (not split). */
    rect: Bounds | null;
    /** Region index annotations are attributed to; {@link NO_REGION} when not split. */
    index: number;
    /** The parent slide's id when split. */
    parentId?: string;
}

const framesOf = (viewer: any): any => viewer?.regionFrames;

/** The views a viewer shows annotations through, in world order (later = on top). */
export function regionViewsOf(viewer: any): RegionView[] {
    const frames: CoreFrame[] = framesOf(viewer)?.list?.() ?? [];
    return frames.map(f => {
        const r = f.rect;
        const v: RegionView = {
            frame: f, ti: f.tiledImage,
            rect: r ? {minX: r.x, minY: r.y, maxX: r.x + r.w, maxY: r.y + r.h} : null,
            index: f.index < 0 ? NO_REGION : f.index,
        };
        if (f.parentId) v.parentId = f.parentId;
        return v;
    });
}

/** Whether the views describe a split slide. */
export function isSplit(views: readonly RegionView[]): boolean {
    return views.length > 0 && views[0].rect !== null;
}

/** The parent slide's id when the viewer shows regions of it (also before a crop is known). */
export function splitParentOf(viewer: any): string | null {
    return framesOf(viewer)?.parentId?.() ?? null;
}

/** Parent-global image px → viewer CSS px affine `[a, b, c, d, e, f]` of one view. */
export function viewMatrix(viewer: any, view: RegionView): number[] | null {
    return framesOf(viewer)?.matrix?.(view.frame) ?? null;
}

/** The region an annotation box belongs to (the core's attribution rule), else {@link NO_REGION}. */
export function attributeBox(viewer: any, minX: number, minY: number, maxX: number, maxY: number): number {
    const i = framesOf(viewer)?.attribute?.({minX, minY, maxX, maxY}) ?? -1;
    return i < 0 ? NO_REGION : i;
}

/** Topmost view whose region is under a screen point, with the global image point there. */
export function viewAt(viewer: any, views: readonly RegionView[], x: number, y: number): {view: RegionView; p: Pt} | null {
    const hit = framesOf(viewer)?.frameAt?.({x, y});
    const view = hit && views.find(v => v.frame.index === hit.frame.index);
    return view ? {view, p: hit.global} : null;
}
