import {iconButton, tags, toast} from "./env";
import type {GLLayer, Host} from "./env";
import type {MenuItem} from "./actions";

const {div, span, button} = tags;

/** One CSV/table line: an ROI and one class inside it (or the ROI's own totals). */
export interface RoiRow {
    roi: string;
    roiId: number;
    roiArea: string;
    className: string;
    count: number;
    area: string;
    fraction: string;
    density: string;
}

const CSV_COLUMNS: (keyof RoiRow)[] = ["roi", "roiId", "roiArea", "className", "count", "area", "fraction", "density"];

/** A table as CSV. Every cell is quoted, and a cell a spreadsheet would run as a formula is defused. */
export function roiRowsToCsv(rows: RoiRow[], header: (column: keyof RoiRow) => string): string {
    const quote = (v: unknown) => {
        const s = String(v ?? "");
        return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, "\"\"")}"`;
    };
    return [CSV_COLUMNS.map(c => quote(header(c))).join(","),
        ...rows.map(r => CSV_COLUMNS.map(c => quote(r[c])).join(","))].join("\n");
}

const fixed = (v: number | undefined, digits: number) => v === undefined || !Number.isFinite(v) ? "" : v.toFixed(digits);

/**
 * Flatten ROI statistics into rows: one per class present in each ROI, plus a
 * total row per ROI. Areas in µm² when the slide is calibrated, px² otherwise.
 */
export function roiRows(stats: AnnotationsGL.RoiStats[], name: (roiId: number) => string,
                        className: (presetId: string) => string, totalLabel: string): RoiRow[] {
    const rows: RoiRow[] = [];
    for (const s of stats) {
        const area = (px: number, um2?: number) => um2 !== undefined ? fixed(um2, 1) : fixed(px, 0);
        const base = {roi: name(s.roiId), roiId: s.roiId, roiArea: area(s.areaPx, s.areaUm2)};
        rows.push({...base, className: totalLabel, count: s.total,
            area: area(s.byPreset.reduce((a, l) => a + l.areaPx, 0), s.areaUm2 !== undefined
                ? s.byPreset.reduce((a, l) => a + (l.areaUm2 ?? 0), 0) : undefined),
            fraction: fixed(s.byPreset.reduce((a, l) => a + l.fraction, 0), 4), density: fixed(s.densityPerMm2, 1)});
        for (const l of s.byPreset) {
            rows.push({...base, className: className(l.presetId), count: l.count, area: area(l.areaPx, l.areaUm2),
                fraction: fixed(l.fraction, 4),
                density: s.areaUm2 ? fixed(l.count / (s.areaUm2 / 1e6), 1) : ""});
        }
    }
    return rows;
}

/**
 * Regions of interest in the UI: the right-click entries, the on-slide label
 * ("ROI 2 · 143"), the "draw only inside ROIs" switch, keys, CSV export and
 * the side-menu section. The engine owns membership and statistics; this only
 * shows them.
 */
export class RoiController {
    /** Viewer id → rebuild of its side-menu section. */
    private readonly _sections = new Map<string, () => void>();
    private _labelTimer: any = 0;
    private readonly _pendingLabels = new Set<GLLayer>();

    constructor(private readonly host: Host) {
        const gl = host.gl;
        const onRois = (e: any) => {
            const layer: GLLayer | undefined = e?.layer;
            if (!layer) return;
            for (const id of e.removed ?? []) layer.setDisplayValue(id, null);
            this._queueLabels(layer);
        };
        // Any edit may move an annotation in or out of an ROI: the numbers follow (computed in the background).
        const onData = (e: any) => { if (e?.layer && e.layer.rois().length) this._queueLabels(e.layer); };
        const events = ["annotation-create", "annotation-update", "annotation-delete", "import"];
        gl.addHandler("roi-changed", onRois);
        gl.addHandler("roi-stats", onRois);
        for (const ev of events) gl.addHandler(ev, onData);
        const onState = () => this._refreshAllSections();
        gl.addHandler("state", onState);
        host.onDispose(() => {
            gl.removeHandler("roi-changed", onRois);
            gl.removeHandler("roi-stats", onRois);
            for (const ev of events) gl.removeHandler(ev, onData);
            gl.removeHandler("state", onState);
            if (this._labelTimer) clearTimeout(this._labelTimer);
            for (const layer of gl.layers()) for (const id of layer.rois()) layer.setDisplayValue(id, null);
        });
        host.onDispose(gl.registerPillSlot({
            id: `${host.id}:roi`, order: 5,
            visible: c => c.layer.isRoi(c.id),
            icon: () => "ph-chart-bar",
            onClick: c => this.showStats(c.layer, c.id),
        }));
        this._registerShortcuts();
        for (const layer of gl.layers()) this._queueLabels(layer);
    }

    private t(key: string, options?: Record<string, unknown>): string {
        return this.host.t(key, options);
    }

    // ------------------------------------------------------------ naming and labels

    /** "ROI 2", or the label the user gave it. */
    name(layer: GLLayer, id: number): string {
        const label = layer.get(id)?.label;
        if (label !== undefined && label !== null && String(label).trim()) return String(label);
        const n = layer.rois().indexOf(id);
        return this.t("roi.name", {n: n >= 0 ? n + 1 : "?"});
    }

    private _queueLabels(layer: GLLayer) {
        this._pendingLabels.add(layer);
        if (this._labelTimer) return;
        // Coalesce a burst of edits (a brush stroke, an import) into one pass.
        this._labelTimer = setTimeout(() => {
            this._labelTimer = 0;
            const layers = Array.from(this._pendingLabels);
            this._pendingLabels.clear();
            for (const l of layers) if (!l.destroyed) this._paintLabels(l);
        }, 50);
    }

    /** The ROI's own name and count in its on-slide label. */
    private _paintLabels(layer: GLLayer) {
        for (const id of layer.rois()) {
            const s = layer.roiSummary(id);
            layer.setDisplayValue(id, s ? this.t("roi.label", {name: this.name(layer, id), count: s.total}) : null);
        }
        this._sections.get(layer.viewer?.id)?.();
    }

    // ------------------------------------------------------------ actions

    /** Mark the annotations as ROIs, or — when all of them already are — take the mark back. */
    toggle(layer: GLLayer, ids: number[]) {
        if (!ids.length) {
            toast(this.t("roi.selectFirst"), "info", 3000, layer.viewer);
            return;
        }
        const on = !ids.every(id => layer.isRoi(id));
        if (!on && ids.every(id => layer.isRoiByClass(id))) {
            toast(this.t("roi.byClass"), "info", 4000, layer.viewer);
            return;
        }
        layer.setRoi(ids, on, {source: "user"});
    }

    toggleConstraint() {
        const gl = this.host.gl;
        const next = gl.settings.roiConstraint === "clip" ? "off" : "clip";
        gl.updateSettings({roiConstraint: next});
        const layer = gl.activeLayer();
        toast(this.t(next === "clip" ? "roi.constraintOn" : "roi.constraintOff"), "info", 2500, layer?.viewer);
    }

    /** Bring the next (or previous) ROI into view and select it. */
    step(layer: GLLayer, dir: 1 | -1) {
        const rois = layer.rois();
        if (!rois.length) {
            toast(this.t("roi.none"), "info", 3000, layer.viewer);
            return;
        }
        const current = layer.selectedIds().find(id => rois.includes(id));
        const at = current === undefined ? (dir > 0 ? -1 : 0) : rois.indexOf(current);
        const next = rois[(at + dir + rois.length) % rois.length];
        layer.selectIds([next]);
        layer.focus(next, {zoom: true});
    }

    selectInside(layer: GLLayer, roiId: number) {
        const ids = Array.from(layer.inRoi(roiId));
        layer.selectIds(ids);
        if (!ids.length) toast(this.t("roi.empty"), "info", 2500, layer.viewer);
    }

    /** A short breakdown of one ROI, inside its viewport. */
    showStats(layer: GLLayer, roiId: number) {
        const [s] = layer.roiStats(roiId);
        if (!s) return;
        const parts = s.byPreset.slice(0, 6).map(l => `${this._className(l.presetId)}: ${l.count}`);
        const density = s.densityPerMm2 !== undefined ? ` · ${this.t("roi.density", {value: s.densityPerMm2.toFixed(1)})}` : "";
        toast(`${this.name(layer, roiId)} — ${this.t("roi.total", {count: s.total})}${density}${parts.length ? ` — ${parts.join(", ")}` : ""}`,
            "info", 8000, layer.viewer);
    }

    private _className(presetId: string): string {
        const gl = this.host.gl;
        return gl.presets.nameOf(gl.presets.byId(presetId)) || presetId || this.t("roi.noClass");
    }

    csv(layer: GLLayer, ids?: number[]): string {
        const stats = layer.roiStats(ids);
        const rows = roiRows(stats, id => this.name(layer, id), p => this._className(p), this.t("roi.allClasses"));
        const calibrated = stats[0]?.areaUm2 !== undefined;
        return roiRowsToCsv(rows, c => this.t(`roi.col.${c}`, {unit: calibrated ? "µm²" : "px²"}));
    }

    copyCsv(layer: GLLayer, ids?: number[]) {
        if (!layer.rois().length) {
            toast(this.t("roi.none"), "info", 3000, layer.viewer);
            return;
        }
        const text = this.csv(layer, ids);
        const clip = (globalThis as any).navigator?.clipboard;
        const done = () => toast(this.t("roi.csvCopied"), "info", 3000, layer.viewer);
        const failed = () => toast(this.t("roi.csvFailed"), "warn", 4000, layer.viewer);
        if (clip?.writeText) clip.writeText(text).then(done, failed);
        else failed();
    }

    /** Right-click entries for the annotations `ids` (the clicked one is `target`). */
    menuItems(layer: GLLayer, ids: number[], target: number | undefined, editing: boolean): MenuItem[] {
        const items: MenuItem[] = [];
        if (target !== undefined && editing) {
            const all = ids.every(id => layer.isRoi(id));
            const byClass = all && ids.every(id => layer.isRoiByClass(id));
            items.push({title: this.t(all ? "roi.unmark" : "roi.mark"), icon: "ph-selection-background",
                disabled: byClass, containerCss: byClass ? "opacity-40 pointer-events-none" : "",
                action: () => this.toggle(layer, ids)});
        }
        const roi = target !== undefined && layer.isRoi(target) ? target : undefined;
        if (roi !== undefined) {
            items.push(
                {title: this.t("roi.selectInside"), icon: "ph-selection-inverse", action: () => this.selectInside(layer, roi)},
                {title: this.t("roi.stats"), icon: "ph-chart-bar", action: () => this.showStats(layer, roi)},
                {title: this.t("roi.copyCsv"), icon: "ph-table", action: () => this.copyCsv(layer, [roi])},
            );
        }
        if (editing && layer.rois().length) {
            const on = this.host.gl.settings.roiConstraint === "clip";
            items.push({title: this.t(on ? "roi.constraintDisable" : "roi.constraintEnable"), icon: "ph-crop",
                action: () => this.toggleConstraint()});
        }
        return items;
    }

    // ------------------------------------------------------------ keys

    private _registerShortcuts() {
        const shortcuts = (globalThis as any).APPLICATION_CONTEXT?.shortcuts;
        if (!shortcuts?.register) return;
        const {host} = this;
        const ns = host.id;
        const base = {
            owner: host.id, type: "press", trigger: "down",
            scope: {requiresCanvasFocus: true, allowInInputs: false},
            categoryPath: ["keymap.cat.annotations"],
            // Unbound by default, like the tool keys: the user picks them in the Keymap panel.
            defaultCombos: [],
        };
        const layerOf = (ctx: any): GLLayer | undefined => {
            const gl = host.gl;
            if (!ctx?.viewer || !gl.visible || !gl.interactionEnabled) return undefined;
            return gl.layerFor(ctx.viewer);
        };
        shortcuts.register({...base, id: "annotations-gl.roi.toggle", titleKey: `${ns}:keymap.roiToggle`,
            handler: (ctx: any) => { const l = layerOf(ctx); if (l && host.gl.editingEnabled) this.toggle(l, l.selectedIds()); }});
        shortcuts.register({...base, id: "annotations-gl.roi.next", titleKey: `${ns}:keymap.roiNext`,
            handler: (ctx: any) => { const l = layerOf(ctx); if (l) this.step(l, 1); }});
        shortcuts.register({...base, id: "annotations-gl.roi.prev", titleKey: `${ns}:keymap.roiPrev`,
            handler: (ctx: any) => { const l = layerOf(ctx); if (l) this.step(l, -1); }});
        shortcuts.register({...base, id: "annotations-gl.roi.constrain", titleKey: `${ns}:keymap.roiConstrain`,
            handler: () => { if (host.gl.editingEnabled) this.toggleConstraint(); }});
    }

    // ------------------------------------------------------------ side menu

    /** The "Regions of interest" section of one viewer's side tab; hidden while the viewer has none. */
    section(viewer: any): {node: HTMLElement; destroy(): void} {
        const {host} = this;
        const list: HTMLElement = div({class: "flex flex-col gap-1"});
        const constrain: HTMLButtonElement = button({type: "button", class: "btn btn-xs btn-ghost gap-1",
            onclick: () => this.toggleConstraint()});
        const node: HTMLElement = div({class: "px-2 mt-2", style: "display:none"},
            div({class: "flex items-center justify-between mb-1"},
                span({class: "text-[10px] uppercase font-bold opacity-50"}, host.t("roi.title")),
                div({class: "flex items-center gap-1"},
                    constrain,
                    iconButton("ph-table", host.t("roi.copyCsvAll"), () => {
                        const layer = host.gl.layerFor(viewer);
                        if (layer) this.copyCsv(layer);
                    }))),
            list);
        const paint = () => {
            const layer = host.gl.layerFor(viewer);
            const rois = layer?.rois() ?? [];
            node.style.display = rois.length ? "" : "none";
            const on = host.gl.settings.roiConstraint === "clip";
            constrain.classList.toggle("btn-active", on);
            constrain.setAttribute("aria-pressed", on ? "true" : "false");
            constrain.title = host.t(on ? "roi.constraintDisable" : "roi.constraintEnable");
            constrain.replaceChildren(tags.i({class: "ph-light ph-crop"}), span(host.t("roi.constraintShort")));
            if (!layer || !rois.length) {
                list.replaceChildren();
                return;
            }
            list.replaceChildren(...rois.slice(0, 200).map(id => {
                const s = layer.roiSummary(id);
                const top = s?.byPreset.slice(0, 3).map(l => `${this._className(l.presetId)} ${l.count}`).join(" · ") ?? "";
                const density = s?.densityPerMm2 !== undefined ? host.t("roi.density", {value: s.densityPerMm2.toFixed(0)}) : "";
                return div({class: "flex items-center gap-1 rounded px-1 py-0.5 hover:bg-base-200 cursor-pointer text-xs",
                    role: "button", tabindex: 0, title: host.t("roi.focus"),
                    onclick: () => { layer.selectIds([id]); layer.focus(id, {zoom: true}); },
                    onmouseenter: () => layer.highlight(id), onmouseleave: () => layer.highlight(null)},
                div({class: "flex flex-col min-w-0 flex-1"},
                    div({class: "flex items-center gap-1"},
                        span({class: "font-semibold truncate"}, this.name(layer, id)),
                        span({class: "badge badge-xs"}, String(s?.total ?? 0)),
                        density ? span({class: "opacity-60"}, density) : null),
                    top ? span({class: "opacity-70 truncate"}, top) : null),
                iconButton("ph-chart-bar", host.t("roi.stats"), () => this.showStats(layer, id)));
            }));
        };
        const viewerId = viewer?.id;
        if (viewerId) this._sections.set(viewerId, paint);
        paint();
        return {node, destroy: () => { if (viewerId && this._sections.get(viewerId) === paint) this._sections.delete(viewerId); }};
    }

    private _refreshAllSections() {
        for (const paint of this._sections.values()) paint();
    }
}
