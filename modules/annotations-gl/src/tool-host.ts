/**
 * The object a tool receives instead of the layer itself. Tools are the slot
 * world (see `ToolHost`); the layer's public API is the id world. Keeping them
 * on separate objects is what lets the layer's type stay id-only.
 */
import type {GLAnnotationLayer} from "./layer";
import type {ToolHost} from "./tools";

export function createToolHost(layer: GLAnnotationLayer): ToolHost {
    const l = layer;
    return Object.freeze({
        idOf: (slot: number) => l.store.idOf(slot),
        slotOf: (id: number) => l.store.slotOf(id),
        view: () => l.view(),
        hitAll: (x: number, y: number, reach?: number) => l.hitAll(x, y, reach),
        get selection() { return l.selection; },
        select: (slots, mode) => l.select(slots, mode),
        selectInBox: (x0, y0, x1, y1, additive) => l.selectInBox(x0, y0, x1, y1, additive),
        selectInRegion: (region, mode) => { l.selectInRegion(region, mode); },
        requestTool: (id: string) => l.requestTool(id),
        setHover: (slot: number) => l.setHover(slot),
        isEditable: (slot: number) => l.isEditable(slot),
        recordOf: (slot: number) => l.recordOf(slot),
        beginEdit: (slots: number[]) => l.beginEdit(slots),
        editChanged: () => l.editChanged(),
        commitEdit: () => l.commitEdit(),
        cancelEdit: () => l.cancelEdit(),
        get editing() { return l.editing; },
        create: (rec, options?) => l.create(rec, options),
        editText: (slot: number, options?) => l.editTextSlot(slot, options),
        replaceGeometry: (slot, rec) => l.replaceGeometry(slot, rec),
        removeSelection: () => l.removeSelection(),
        requestRender: () => l.requestRender(),
        setCursor: (cursor: string) => l.setCursor(cursor),
        presetColor: (slot?: number) => l.presetColor(slot),
        get settings() { return l.settings; },
        readViewport: (options?) => l.readViewport(options),
        snap: (x: number, y: number, radiusPx?: number) => l.snap(x, y, radiusPx),
        setPreview: (ownerId: string, records) => l.setPreview(ownerId, records),
        get viewer() { return l.viewer; },
        brush: (target, path, radius, mode, cell) => l.brush(target, path, radius, mode, cell),
        beginBrush: (target, radius, mode, cell) => l.beginBrush(target, radius, mode, cell),
        extendBrush: (points: number[]) => l.extendBrush(points),
        endBrush: () => l.endBrush(),
        cancelBrush: () => l.cancelBrush(),
        combine: (target, rings, mode, cell) => l.combine(target, rings, mode, cell),
        settingsChanged: () => l.settingsChanged(),
        get toolHeld() { return l.toolHeld; },
        notify: (text: string) => l.notify(text),
        promotePreview: (ownerId: string, indices?: number[]) => l.promotePreview(ownerId, indices),
        t: (key: string) => l.t(key),
        activePresetId: (button?) => l.activePresetId(button),
        get button() { return l.button; },
    } satisfies ToolHost);
}
