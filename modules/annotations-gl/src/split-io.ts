/**
 * Persistence of a slide shown `sidebyside` (core virtual regions, see
 * `src/VIRTUAL_VIEWPORTS_SPLIT.md`): one viewer per region, all of them the
 * PARENT slide to the IO pipeline, so the parent's one bundle is shared.
 *
 * - **Export** merges every region viewer's annotations into one payload —
 *   shaped exactly like the un-split slide's, since coordinates are already
 *   parent-global (`region-views.ts`).
 * - **Import** is stashed per parent and each region viewer claims the
 *   annotations whose centre lies in its region, when its region is known
 *   (viewers open, and learn their crop, at different times).
 * - What no region has claimed yet stays in the stash and is exported with
 *   the rest: a save never drops an annotation that is not on screen.
 *
 * Pure: no DOM, no globals.
 */
import type {AnnotationRecord, Bounds, GLAnnotationModel, LayerRecord, PresetRecord} from "./types";

function centreOf(rec: AnnotationRecord): {x: number; y: number} | null {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const r of rec.rings || []) {
        for (let i = 0; i + 1 < r.length; i += 2) {
            const x = r[i], y = r[i + 1];
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
        }
    }
    return minX === Infinity ? null : {x: (minX + maxX) / 2, y: (minY + maxY) / 2};
}

function inside(r: Bounds, p: {x: number; y: number}): boolean {
    return p.x >= r.minX && p.x <= r.maxX && p.y >= r.minY && p.y <= r.maxY;
}

interface Stash {
    objects: AnnotationRecord[];
    presets: PresetRecord[];
    layers: LayerRecord[];
    activeLayerId?: string;
    format?: string;
    /** Region keys that took their share. */
    claimed: Set<string>;
}

export class SplitDemux {
    private readonly _byParent = new Map<string, Stash>();

    /** Keep a decoded payload of a split parent for its region viewers to claim. */
    stash(parentId: string, model: GLAnnotationModel, format?: string) {
        this._byParent.set(parentId, {
            objects: model.objects.slice(), presets: model.presets, layers: model.layers,
            activeLayerId: model.activeLayerId, format, claimed: new Set(),
        });
    }

    has(parentId: string): boolean {
        return this._byParent.has(parentId);
    }

    /** Whether a region already took its share of the current payload. */
    claimed(parentId: string, regionKey: string): boolean {
        return this._byParent.get(parentId)?.claimed.has(regionKey) ?? false;
    }

    /**
     * Take out the annotations whose centre lies in `rect` (all of them with
     * `null`). Null when there is no payload or the region already claimed.
     */
    claim(parentId: string, regionKey: string, rect: Bounds | null): {model: GLAnnotationModel; format?: string} | null {
        const st = this._byParent.get(parentId);
        if (!st || st.claimed.has(regionKey)) return null;
        st.claimed.add(regionKey);
        const mine: AnnotationRecord[] = [], rest: AnnotationRecord[] = [];
        for (const o of st.objects) {
            const c = rect ? centreOf(o) : null;
            (!rect || (c && inside(rect, c)) ? mine : rest).push(o);
        }
        st.objects = rest;
        return {
            model: {objects: mine, presets: st.presets, layers: st.layers, activeLayerId: st.activeLayerId},
            format: st.format,
        };
    }

    /** Annotations of the payload no region has claimed. */
    leftovers(parentId: string): AnnotationRecord[] {
        return this._byParent.get(parentId)?.objects ?? [];
    }

    clear(parentId?: string) {
        if (parentId === undefined) this._byParent.clear(); else this._byParent.delete(parentId);
    }
}

/** One model of several: objects in the given order, classes and layers by id (first wins). */
export function mergeModels(models: GLAnnotationModel[], extra: AnnotationRecord[] = []): GLAnnotationModel {
    const presets = new Map<string, PresetRecord>(), layers = new Map<string, LayerRecord>();
    const objects: AnnotationRecord[] = [];
    let activeLayerId: string | undefined;
    for (const m of models) {
        objects.push(...m.objects);
        for (const p of m.presets) if (!presets.has(p.presetID)) presets.set(p.presetID, p);
        for (const l of m.layers) if (!layers.has(l.id)) layers.set(l.id, l);
        activeLayerId ??= m.activeLayerId;
    }
    objects.push(...extra);
    const out: GLAnnotationModel = {objects, presets: Array.from(presets.values()), layers: Array.from(layers.values())};
    if (activeLayerId !== undefined) out.activeLayerId = activeLayerId;
    return out;
}
