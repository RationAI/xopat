import {toast} from "./env";
import type {GLLayer, Host} from "./env";
import type {PresetController} from "./presets/controller";
import type {RoiController} from "./roi";

/** One menu entry, in the shape `ContextMenu` and `CanvasContextMenu` take. */
export interface MenuItem {
    title: string;
    action?: () => void;
    icon?: string;
    iconCss?: string;
    containerCss?: string;
    disabled?: boolean;
    children?: MenuItem[];
}

/**
 * Bulk edits copy every record they touch (that is what makes them undoable).
 * Above this many annotations the copy alone would stall the page, so the
 * action is refused with an explanation instead.
 */
export const BULK_LIMIT = 50_000;

/** What "alike" means in Group and Select similar: criterion, label key, icon. */
const SIMILARITY: [AnnotationsGL.SimilarityCriterion, string, string][] = [
    ["kind", "context.sameShapeType", "ph-shapes"], ["preset", "context.samePreset", "ph-tag"],
    ["author", "context.sameAuthor", "ph-user"], ["category", "context.sameCategoryText", "ph-text-aa"],
];

export interface ActionContext {
    layer: GLLayer;
    /** The annotation the menu was opened on, if any. */
    target?: number;
    /** Image position of the click, when the menu came from the slide. */
    at?: {x: number; y: number};
    /** `canvas`, `board`, or a caller's own name. */
    source: string;
}

/** Everything a menu can do to annotations. Shared by the slide's right-click menu and the annotation list. */
export class AnnotationActions {
    /** Region-of-interest entries; set by the plugin once its controller exists. */
    rois?: RoiController;

    constructor(private readonly host: Host, private readonly presets: PresetController) {}

    private t(key: string, options?: Record<string, unknown>): string {
        return this.host.t(key, options);
    }

    /** Refuse — and say so — when a bulk edit is larger than can be made undoable. */
    withinLimit(count: number): boolean {
        if (count <= BULK_LIMIT) return true;
        toast(this.t("errors.tooMany", {count, limit: BULK_LIMIT}), "warn", 6000);
        return false;
    }

    private _layerName(layer: GLLayer, id: string): string {
        return layer.layers.byId(id)?.name || this.t("board.layerName", {name: id});
    }

    newLayer(layer: GLLayer, collapsed = false): string {
        const l = layer.layers.create(this.t("board.layerName", {name: String(layer.layers.ordered().length + 1)}));
        if (collapsed) layer.layers.setCollapsed(l.id, true);
        return l.id;
    }

    moveToLayer(layer: GLLayer, ids: number[], layerId: string | null) {
        if (!ids.length || !this.withinLimit(ids.length)) return;
        layer.setLayer(ids, layerId ?? this.newLayer(layer), {source: "user"});
    }

    paste(layer: GLLayer, at?: {x: number; y: number}) {
        const size = layer.imageSize();
        if (at && size && (at.x < 0 || at.y < 0 || at.x > size.w || at.y > size.h)) {
            toast(this.t("errors.pasteOutOfBounds"), "warn", 3000, layer.viewer);
            return;
        }
        this.host.gl.paste(layer, at);
    }

    /** Lock or release. An imposed lock is not the user's to lift, so it is not offered. */
    private _lockItem(layer: GLLayer, ids: number[]): MenuItem | null {
        const states = ids.map(id => ({id, state: layer.lockStateOf(id)})).filter(x => x.state);
        if (!states.length) return null;
        const locked = states.every(x => x.state!.locked);
        const releasable = states.filter(x => x.state!.releasable).map(x => x.id);
        if (locked && !releasable.length) return null;
        return {
            title: this.t(locked ? "lock.unlock" : "lock.lock"), icon: locked ? "ph-lock-open" : "ph-lock",
            action: () => layer.setFlags(locked ? releasable : ids.filter(id => !layer.lockStateOf(id)?.locked), {locked: !locked}, {source: "user"}),
        };
    }

    /** Entries that file the given annotations under a layer: every layer but `except`, and a new one. */
    layerChoices(layer: GLLayer, except: string | undefined, pick: (layerId: string | null) => void): MenuItem[] {
        const items: MenuItem[] = layer.layers.ordered().slice().reverse().filter(l => l.id !== except)
            .map(l => ({title: this._layerName(layer, l.id), icon: "ph-stack", action: () => pick(l.id)}));
        items.push({title: this.t("context.newLayer"), icon: "ph-stack-plus", action: () => pick(null)});
        return items;
    }

    /** The items for one right-click. */
    build(ctx: ActionContext): MenuItem[] {
        const {host, presets} = this;
        const gl = host.gl;
        const {layer, target} = ctx;
        const editing = gl.editingEnabled;
        const selected = layer.selectedIds();
        // The click pertains to the whole selection when it landed on a part of it.
        const ids = target === undefined ? [] : (selected.includes(target) ? selected : [target]);
        const row = target === undefined ? null : layer.rowOf(target);
        const items: MenuItem[] = [];
        const disabledCss = "opacity-40 pointer-events-none";

        const classChoices = (pick: (presetId: string) => void): MenuItem[] => presets.ordered().map(p => ({
            title: presets.nameOf(p), icon: "ph-tag", iconCss: `color: ${/^#[0-9a-f]{6}$/i.test(p.color) ? p.color : "inherit"};`,
            containerCss: presets.isUnpreferred(p.presetID) || presets.isOther(p.presetID) ? "opacity-50" : "",
            action: () => pick(p.presetID),
        }));
        if (target !== undefined && editing) {
            items.push({title: this.t("context.changePreset"), icon: "ph-tag", children: classChoices(presetId => {
                if (this.withinLimit(ids.length)) layer.updateMany(ids, r => ({...r, presetId}), {label: "preset", source: "user"});
            })});
        } else if (target === undefined && presets.enabled) {
            items.push({title: this.t("context.selectPresetLeft"), icon: "ph-tag", children: classChoices(presetId => { presets.bind(presetId, "primary"); })});
        }

        const canPaste = editing && gl.clipboardSize > 0 && ctx.source === "canvas";
        items.push(
            {title: this.t("context.copy"), icon: "ph-copy", disabled: !ids.length, containerCss: ids.length ? "" : disabledCss,
                action: () => gl.copy(layer)},
            {title: this.t("context.cut"), icon: "ph-scissors", disabled: !ids.length || !editing, containerCss: ids.length && editing ? "" : disabledCss,
                action: () => gl.cut(layer)},
            {title: this.t("context.paste"), icon: "ph-clipboard", disabled: !canPaste, containerCss: canPaste ? "" : disabledCss,
                action: () => this.paste(layer, ctx.at)},
        );
        // Clicked off the selection's annotations (or on empty slide): Delete still means the selection.
        const doomed = ids.length ? ids : selected;
        const canDelete = doomed.length > 0 && editing;
        items.push({title: doomed.length > 1 ? this.t("context.deleteSelection", {count: doomed.length}) : this.t("context.delete"),
            icon: "ph-trash", disabled: !canDelete, containerCss: canDelete ? "" : disabledCss,
            action: () => {
                if (!this.withinLimit(doomed.length)) return;
                if (doomed !== selected) layer.selectIds(doomed);
                layer.removeSelection();
            }});
        items.push({title: this.t("context.selection"), icon: "ph-selection", children: this._selectionItems(layer, target, row?.layerId, selected.length > 0)});

        if (target !== undefined && editing) {
            if (gl.layersEnabled) {
                // Offering the layer everything already sits in would be a no-op.
                const shared = ids.every(id => layer.rowOf(id)?.layerId === row?.layerId) ? row?.layerId : undefined;
                items.push({
                    title: ids.length > 1 ? this.t("context.moveSelectionToLayer", {count: ids.length}) : this.t("context.moveToLayer"),
                    icon: "ph-stack", children: this.layerChoices(layer, shared, id => this.moveToLayer(layer, ids, id)),
                });
                items.push({title: this.t("context.group"), icon: "ph-folders", children: this._groupItems(layer, target, selected, row?.layerId)});
            }
            items.push(
                {title: this.t("context.bringToFront"), icon: "ph-arrow-line-up", action: () => { if (this.withinLimit(ids.length)) layer.moveOrder(ids, "front"); }},
                {title: this.t("context.sendToBack"), icon: "ph-arrow-line-down", action: () => { if (this.withinLimit(ids.length)) layer.moveOrder(ids, "back"); }},
            );
            const plane = layer.currentPlane();
            if (plane >= 0) {
                // On a z-stack: pin to the plane in view, or show on every plane.
                items.push({title: this.t("context.plane"), icon: "ph-stack-simple", children: [
                    {title: this.t("context.planeOnlyThis", {plane: plane + 1}), icon: "ph-square-half-bottom",
                        action: () => { if (this.withinLimit(ids.length)) layer.setZRange(ids, [plane, plane], {source: "user"}); }},
                    {title: this.t("context.planeAll"), icon: "ph-stack",
                        action: () => { if (this.withinLimit(ids.length)) layer.setZRange(ids, null, {source: "user"}); }},
                ]});
            }
            const lock = this._lockItem(layer, ids);
            if (lock) items.push(lock);
            if (gl.isPrivacySupported()) {
                const isPrivate = ids.every(id => layer.rowOf(id)?.private);
                items.push({title: this.t(isPrivate ? "privacy.unmark" : "privacy.mark"), icon: isPrivate ? "ph-eye" : "ph-eye-slash",
                    action: () => layer.setFlags(ids, {private: !isPrivate}, {source: "user"})});
            }
        }
        if (this.rois) items.push(...this.rois.menuItems(layer, ids, target, editing));
        if (target !== undefined) {
            items.push({title: this.t("context.focus"), icon: "ph-crosshair", action: () => layer.focus(target)});
        }
        return items;
    }

    /** "Selection": select all / in layer / similar, deselect, and delete everything visible. */
    private _selectionItems(layer: GLLayer, target: number | undefined, ownLayer: string | undefined, anySelected: boolean): MenuItem[] {
        const gl = this.host.gl;
        const items: MenuItem[] = [{title: this.t("context.selectAll"), icon: "ph-selection-all", action: () => { layer.selectAll(); }}];
        if (ownLayer && gl.layersEnabled) {
            items.push({title: this.t("context.selectAllInLayer"), icon: "ph-stack", action: () => { layer.selectAll({layerId: ownLayer}); }});
        }
        if (target !== undefined) {
            items.push({title: this.t("context.selectSimilar"), icon: "ph-funnel", children: SIMILARITY.map(([criterion, key, icon]) => ({
                title: this.t(key), icon, action: () => {
                    if (!layer.selectSimilar(target, criterion)) toast(this.t("errors.nothingSimilar"), "info", 2500, layer.viewer);
                },
            }))});
        }
        items.push({title: this.t("context.deselect"), icon: "ph-selection-slash", disabled: !anySelected,
            containerCss: anySelected ? "" : "opacity-40 pointer-events-none", action: () => layer.selectIds([])});
        if (gl.editingEnabled && layer.count > 0) {
            items.push({title: this.t("context.deleteAll"), icon: "ph-trash", iconCss: "color: var(--color-error);",
                action: () => { void this.deleteAllVisible(layer); }});
        }
        return items;
    }

    /** Delete every visible annotation the user may delete, after asking. One undo step. */
    async deleteAllVisible(layer: GLLayer) {
        const before = layer.selectedIds();
        const count = layer.selectAll();
        if (!count || !this.withinLimit(count)) { layer.selectIds(before); return; }
        const ok = await (globalThis as any).UI.Modal.confirm({
            header: this.t("context.deleteAll"),
            body: this.t("context.deleteAllConfirm", {count}),
            confirmLabel: this.t("context.delete"),
        });
        if (ok) layer.removeSelection(); else layer.selectIds(before);
    }

    /** "Group": file the selection, or everything like the clicked annotation, under one layer. */
    private _groupItems(layer: GLLayer, target: number, selected: number[], ownLayer: string | undefined): MenuItem[] {
        const targets = (pick: (t: {layerId: string} | {collapsed: boolean}) => void): MenuItem[] => [
            {title: this.t("context.newCollapsedLayer"), icon: "ph-stack-plus", action: () => pick({collapsed: true})},
            ...layer.layers.ordered().slice().reverse().filter(l => l.id !== ownLayer)
                .map(l => ({title: this._layerName(layer, l.id), icon: "ph-stack", action: () => pick({layerId: l.id})})),
        ];
        const many = selected.length >= 2;
        const items: MenuItem[] = [{
            title: this.t("context.fromSelection", {count: selected.length}), icon: "ph-selection",
            disabled: !many, containerCss: many ? "" : "opacity-40 pointer-events-none",
            children: many ? targets(t => this.moveToLayer(layer, selected, "layerId" in t ? t.layerId : this.newLayer(layer, true))) : undefined,
        }];
        for (const [criterion, key, icon] of SIMILARITY) {
            items.push({title: this.t(key), icon, children: targets(t => {
                const done = layer.groupByCriterion(target, criterion,
                    "layerId" in t ? t : {name: this.t("board.layerName", {name: String(layer.layers.ordered().length + 1)}), collapsed: true},
                    {source: "user"});
                if (!done) toast(this.t("errors.nothingToGroup"), "info", 2500, layer.viewer);
            })});
        }
        return items;
    }
}
