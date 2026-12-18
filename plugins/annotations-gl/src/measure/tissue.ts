/**
 * Tissue ratio: what share of the tissue around an annotation the annotation
 * covers. The tissue mask comes from the `pathology-foundation` module, which
 * outlines the tissue of the current view as polygons in this viewer's
 * annotation layer (`annotateTissue`); this keeps the islands that belong to
 * the subject and divides the areas.
 *
 * Which islands belong: the one nearest the subject (the one it sits on, else
 * the closest) always; the others when they lie within `factor` × the width of
 * the current view — so the rule follows the zoom. Islands left out are removed:
 * this call created them a moment ago. Kept islands go to the back, so they do
 * not swallow clicks meant for the subject drawn on them.
 */
import type {GLLayer} from "../env";
import type {MeasurementEngine} from "./engine";
import {areaRatio, rankByProximity} from "./geometry";

export type TissueReason = "no-pathology" | "no-image" | "tissue-empty" | "not-area";

export interface TissueResult {
    islands: number[];
    ratio: number;
    annotationAreaPx: number;
    tissueAreaPx: number;
    /** Why nothing was derived (a `TissueReason`, or a failure message). */
    reason: string | null;
}

const DEFAULT_FACTOR = 0.25;

function pathologyModule(): any {
    try {
        return (globalThis as any).singletonModule?.("pathology-foundation") ?? null;
    } catch {
        return null;
    }
}

export function tissueAvailable(): boolean {
    return typeof pathologyModule()?.annotateTissue === "function";
}

/** Width of the current view in image px — the unit `factor` is a fraction of. */
function viewWidthImagePx(viewer: any): number {
    const image = viewer?.scalebar?.getReferencedTiledImage?.() || viewer?.world?.getItemAt?.(0);
    // Unrotated: a turned view is as wide as it was before it was turned.
    const bounds = viewer?.viewport?.getBoundsNoRotate?.() ?? viewer?.viewport?.getBounds?.();
    if (!image || !bounds) return NaN;
    const tl = image.viewportToImageCoordinates(bounds.x, bounds.y);
    const br = image.viewportToImageCoordinates(bounds.x + bounds.width, bounds.y + bounds.height);
    return Math.abs(br.x - tl.x);
}

export async function deriveTissueRatio(engine: MeasurementEngine, layer: GLLayer, subjectId: number,
                                        opts: {factor?: number; driver?: string} = {}): Promise<TissueResult> {
    const none = (reason: string): TissueResult => ({islands: [], ratio: NaN, annotationAreaPx: NaN, tissueAreaPx: NaN, reason});
    const pathology = pathologyModule();
    if (typeof pathology?.annotateTissue !== "function") return none("no-pathology");
    const subject = engine.outlineOf(layer, subjectId);
    if (!subject) return none("no-image");
    if (!Number.isFinite(subject.areaPx)) return none("not-area");

    // Keep what the user had selected: the islands must not take the selection.
    const previous = layer.selectedIds();
    let created: number[];
    try {
        const result = await pathology.annotateTissue(layer.viewer, {driver: opts.driver});
        created = (result?.annotationIds || []).map(Number).filter((id: number) => Number.isFinite(id));
    } catch (err: any) {
        return none(err?.message || String(err));
    }
    await layer.whenSettled();
    if (!created.length) return none("tissue-empty");

    const factor = Number.isFinite(opts.factor) && (opts.factor as number) >= 0 ? opts.factor as number : DEFAULT_FACTOR;
    const reach = factor * viewWidthImagePx(layer.viewer);
    const ranked = rankByProximity(subject, engine.outlinesOf(layer, created));
    const keep = ranked.length
        ? ranked.filter((r, i) => i === 0 || r.distancePx <= (Number.isFinite(reach) ? reach : Infinity)).map(r => r.outline)
        : engine.outlinesOf(layer, created);
    const kept = new Set(keep.map(o => o.id));
    const rejected = created.filter(id => !kept.has(id));
    if (rejected.length) layer.remove(rejected);
    if (kept.size) layer.moveOrder(Array.from(kept), "back");
    layer.selectIds(previous);
    await layer.whenSettled();

    const r = areaRatio([subject], keep);
    return {islands: Array.from(kept), ratio: r.ratio, annotationAreaPx: r.numeratorAreaPx, tissueAreaPx: r.denominatorAreaPx, reason: null};
}
