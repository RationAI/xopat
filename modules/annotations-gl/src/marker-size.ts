/**
 * How big a point marker is on screen. At native resolution and closer it is
 * `pointPx`; zoomed out it shrinks with the square root of the zoom, down to
 * `pointMinPx`, so a dense field of points (nuclei, cells) stays readable
 * instead of fusing into blobs. Drawing, hit-testing, density planning and the
 * pill above a marker all go through this, so what you see is what you click.
 */
export interface MarkerSizeSettings {
    /** CSS px radius at native resolution and closer. */
    pointPx: number;
    /** CSS px radius the marker never shrinks below. Absent = 2; `>= pointPx` keeps a constant size. */
    pointMinPx?: number;
}

export const DEFAULT_POINT_MIN_PX = 2;

/** Marker radius in CSS px at `scale` CSS px per image px. */
export function pointPxAt(s: MarkerSizeSettings, scale: number): number {
    const max = s.pointPx;
    const min = Math.min(max, s.pointMinPx ?? DEFAULT_POINT_MIN_PX);
    if (!(scale > 0) || scale >= 1) return max;
    return Math.max(min, max * Math.sqrt(scale));
}
