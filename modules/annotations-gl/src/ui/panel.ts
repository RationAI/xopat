/**
 * Test panel for annotations-gl: every feature of the module reachable from one
 * floating window (tools, classes, layers, list, selection details + comments,
 * import/export, load generator, renderer stats).
 *
 * Built from `UI.FloatingWindow` + van.js + DaisyUI classes, like the
 * annotations plugin's own windows. All strings come from the module locale.
 */
import type {GLAnnotationLayer} from "../layer";
import type {LayerSettings} from "../layer";
import type {AnnotationComment, AnnotationRecord} from "../types";
import {Shape} from "../types";
import {GLRenderer} from "../gl/renderer";
import type {ToolRegistry} from "../tool-registry";
import {KINDS, kindTitle} from "../kinds";
import {DENSITY_MODES} from "../density";
import type {DensityMode} from "../density";

/** What the panel needs from the module. */
export interface PanelHost {
    readonly id: string;
    readonly presets: import("../presets").PresetRegistry;
    readonly settings: LayerSettings;
    readonly layersEnabled: boolean;
    t(key: string, opts?: any): string;
    activePresetId(): string;
    setActivePreset(id: string): void;
    readonly editingEnabled: boolean;
    setEditingEnabled(on: boolean): void;
    readonly interactionEnabled: boolean;
    setInteractionEnabled(on: boolean): void;
    readonly visible: boolean;
    setVisible(on: boolean): void;
    readonly toolId: string;
    readonly tools: ToolRegistry;
    setTool(id: string): boolean;
    toolTitle(id: string): string;
    updateSettings(patch: Partial<LayerSettings>): void;
    activeLayer(): GLAnnotationLayer | undefined;
    copy(layer: GLAnnotationLayer | undefined): void;
    paste(layer: GLAnnotationLayer | undefined): void;
    readonly clipboardSize: number;
    defaultFormat(): string;
    encode(layer: GLAnnotationLayer, format: string, onlyIds?: number[]): Promise<string | Uint8Array>;
    importInto(layer: GLAnnotationLayer, data: unknown, replace: boolean, fileName?: string): Promise<{added: number; skipped: number}>;
    addHandler(ev: string, fn: (e: any) => void): void;
    removeHandler(ev: string, fn: (e: any) => void): void;
    log(level: "warn" | "error", ...args: any[]): void;
}

const TABS = ["tools", "classes", "layers", "list", "selection", "data"] as const;
type Tab = typeof TABS[number];

function dialog(msg: string, kind: "info" | "warn" | "error" = "info") {
    const D = (globalThis as any).Dialogs;
    if (!D?.show) return;
    D.show(msg, 4000, kind === "error" ? D.MSG_ERR : kind === "warn" ? D.MSG_WARN : D.MSG_INFO);
}

export class AnnotationsGLPanel {
    private _win: any = null;
    private readonly _rev: any;
    private readonly _tab: any;
    private readonly _stats: any;
    private _statsTimer: any = null;
    private _bumpRaf = 0;
    private _listMode: "viewport" | "all" | "selected" = "viewport";
    private _listFilter = "";
    private _genCount = 100000;
    private _genKind: "polygon" | "rect" | "point" = "polygon";
    private _exportFormat: string;
    private _exportScope: "all" | "selected" = "all";
    private _commentDraft = "";
    private readonly _onEvent = () => this._bump();

    constructor(private m: PanelHost) {
        const van = (globalThis as any).van;
        this._rev = van.state(0);
        this._tab = van.state("tools" as Tab);
        this._stats = van.state("");
        this._exportFormat = m.defaultFormat();
        for (const ev of ["change", "state", "tool", "preset-select", "viewer-attached", "viewer-detached",
            "tool-registered", "tool-unregistered"]) {
            m.addHandler(ev, this._onEvent);
        }
        m.presets.on(this._onEvent);
        VIEWER_MANAGER.addHandler("active-viewer-changed", this._onEvent);
        const history = (globalThis as any).APPLICATION_CONTEXT?.history;
        for (const ev of ["push", "undo", "redo"]) history?.addHandler?.(ev, this._onEvent);
    }

    private _bump() {
        if (this._bumpRaf) return;
        this._bumpRaf = requestAnimationFrame(() => {
            this._bumpRaf = 0;
            this._rev.val = this._rev.val + 1;
        });
    }

    private t(key: string, opts?: any): string {
        return this.m.t(key, opts);
    }

    open(tab?: Tab) {
        if (tab) this._tab.val = tab;
        const UI = (globalThis as any).UI;
        if (this._win?.isOpened?.()) {
            this._win.focus?.();
            return;
        }
        this._win = new UI.FloatingWindow({
            id: "annotations-gl-panel",
            title: this.t("meta.name"),
            width: 400,
            height: 620,
            closable: true,
            onClose: () => {
                this._stopStats();
                (globalThis as any).USER_INTERFACE?.AppBar?.Chrome?.unregister?.("annotations-gl-panel");
            },
        }, this._content());
        this._win.open();
        this._startStats();
        // Enrol in the app bar's "hide UI" button (floaters outside the View system must).
        const el = () => document.getElementById("annotations-gl-panel");
        (globalThis as any).USER_INTERFACE?.AppBar?.Chrome?.register?.("annotations-gl-panel", {
            is: () => !!el() && el()!.style.display !== "none",
            on: () => { const e = el(); if (e) e.style.display = ""; },
            off: () => { const e = el(); if (e) e.style.display = "none"; },
        });
    }

    private _startStats() {
        this._stopStats();
        this._statsTimer = setInterval(() => {
            const l = this.m.activeLayer();
            if (!l) { this._stats.val = this.t("ui.noViewer"); return; }
            const s = l.renderer.stats;
            this._stats.val = this.t("ui.stats", {
                count: l.count.toLocaleString(),
                chunks: s.chunks, visible: s.visibleChunks, built: s.builtChunks, pending: s.pendingBuilds,
                gpu: (s.gpuBytes / 1048576).toFixed(1), frame: s.lastFrameMs.toFixed(1), build: s.lastBuildMs.toFixed(1),
            });
            if (!this._win?.isOpened?.()) this._stopStats();
        }, 500);
    }

    private _stopStats() {
        if (this._statsTimer) clearInterval(this._statsTimer);
        this._statsTimer = null;
    }

    // ================================================================ layout

    private _content(): HTMLElement {
        const van = (globalThis as any).van;
        const {div, button, span, i} = van.tags;
        const tabs = div({class: "tabs tabs-boxed tabs-xs flex-wrap shrink-0", role: "tablist"},
            ...TABS.filter(id => id !== "layers" || this.m.layersEnabled).map(id => button({
                class: () => `tab ${this._tab.val === id ? "tab-active" : ""}`,
                role: "tab",
                onclick: () => { this._tab.val = id; },
            }, this.t(`ui.tab.${id}`))));
        const body = div({class: "flex-1 overflow-y-auto p-2 text-sm"}, () => {
            this._rev.val;
            const tab = this._tab.val as Tab;
            const layer = this.m.activeLayer();
            if (!layer) return div({class: "opacity-60"}, this.t("ui.noViewer"));
            switch (tab) {
                case "tools": return this._tools(layer);
                case "classes": return this._classes(layer);
                case "layers": return this.m.layersEnabled ? this._layers(layer) : this._tools(layer);
                case "list": return this._list(layer);
                case "selection": return this._selection(layer);
                case "data": return this._data(layer);
            }
            return div();
        });
        const footer = div({class: "shrink-0 px-2 py-1 text-[10px] opacity-60 font-mono border-t border-base-300 flex gap-1 items-center"},
            i({class: "ph-light ph-chart-bar"}), span(() => this._stats.val));
        return div({class: "flex flex-col h-full min-h-0"}, tabs, body, footer);
    }

    private _section(title: string, ...children: any[]) {
        const {div} = (globalThis as any).van.tags;
        return div({class: "mb-3"},
            div({class: "text-[10px] font-bold uppercase tracking-widest opacity-50 mb-1"}, title),
            ...children);
    }

    private _toggle(labelText: string, value: boolean, onChange: (v: boolean) => void) {
        const {label, input, span} = (globalThis as any).van.tags;
        return label({class: "label cursor-pointer justify-start gap-2 py-0.5"},
            input({type: "checkbox", class: "toggle toggle-xs toggle-primary", checked: value,
                onchange: (e: any) => onChange(!!e.target.checked)}),
            span({class: "label-text text-xs"}, labelText));
    }

    private _select(labelText: string, value: string, choices: [string, string][], onChange: (v: string) => void) {
        const {label, select, option, div} = (globalThis as any).van.tags;
        return div({class: "flex items-center gap-2 py-0.5"},
            label({class: "text-xs w-28 shrink-0"}, labelText),
            select({class: "select select-bordered select-xs flex-1 min-w-0", "aria-label": labelText,
                    onchange: (e: any) => onChange(e.target.value)},
                choices.map(([v, text]) => option({value: v, selected: v === value}, text))));
    }

    private _slider(labelText: string, value: number, min: number, max: number, step: number, onChange: (v: number) => void) {
        const {label, input, span, div} = (globalThis as any).van.tags;
        return div({class: "flex items-center gap-2 py-0.5"},
            label({class: "text-xs w-28 shrink-0"}, labelText),
            input({type: "range", class: "range range-xs flex-1", min, max, step, value,
                oninput: (e: any) => onChange(Number(e.target.value))}),
            span({class: "text-xs w-10 text-right font-mono"}, String(value)));
    }

    private _btn(text: string, icon: string, onClick: () => void, opts: {disabled?: boolean; danger?: boolean; title?: string} = {}) {
        const {button, i} = (globalThis as any).van.tags;
        return button({
            class: `btn btn-xs ${opts.danger ? "btn-error btn-outline" : "btn-ghost border border-base-300"}`,
            disabled: !!opts.disabled, title: opts.title ?? text, onclick: onClick,
        }, i({class: `ph-light ${icon}`}), text);
    }

    private _presetSelect(value: string, onChange: (id: string) => void, disabled = false) {
        const {select, option} = (globalThis as any).van.tags;
        return select({class: "select select-xs select-bordered w-full", disabled, onchange: (e: any) => e.target.value && onChange(e.target.value)},
            value ? null : option({value: "", selected: true, disabled: true}, this.t("ui.choose")),
            ...this.m.presets.all().map(p => option({value: p.presetID, selected: p.presetID === value}, this.m.presets.nameOf(p))));
    }

    // ================================================================ tabs

    /** Options an extension tool contributes for the active tool (a node or a component). */
    private _toolControls(layer: GLAnnotationLayer): Node | null {
        const desc = this.m.tools.get(this.m.toolId);
        const tool = layer.toolById(this.m.toolId);
        if (!desc?.controls || !tool) return null;
        try {
            const out: any = desc.controls({host: layer.toolHost, tool, refresh: () => this._bump()});
            const node = out instanceof Node ? out : typeof out?.create === "function" ? out.create() : null;
            if (!(node instanceof Node)) return null;
            const {div} = (globalThis as any).van.tags;
            return div({class: "mt-2"}, node);
        } catch (e) {
            this.m.log("warn", `[annotations-gl] controls of tool '${desc.id}' failed:`, e);
            return null;
        }
    }

    private _tools(layer: GLAnnotationLayer) {
        const van = (globalThis as any).van;
        const {div, button, i} = van.tags;
        const m = this.m, s = m.settings;
        const history = (globalThis as any).APPLICATION_CONTEXT?.history;
        const toolBar = div({class: "grid grid-cols-6 gap-1"},
            ...m.tools.list().map(desc => button({
                class: `btn btn-sm ${m.toolId === desc.id ? "btn-primary" : "btn-ghost border border-base-300"}`,
                title: m.toolTitle(desc.id),
                "aria-label": m.toolTitle(desc.id),
                disabled: !desc.readOnly && !m.editingEnabled,
                onclick: () => m.setTool(desc.id),
            }, i({class: `ph-light ${desc.icon} text-lg`}))));
        const active = m.tools.get(m.toolId);
        const hint = active?.hintKey ? $.t(active.hintKey) : active?.builtin ? this.t(`ui.tools.hint.${m.toolId}`) : "";
        return div(
            this._section(this.t("ui.tools.title"), toolBar,
                hint ? div({class: "text-[11px] opacity-60 mt-1"}, hint) : null,
                this._toolControls(layer)),
            this._section(this.t("ui.tools.activeClass"),
                this._presetSelect(m.activePresetId(), id => m.setActivePreset(id))),
            this._section(this.t("ui.tools.history"),
                div({class: "flex gap-1 flex-wrap"},
                    this._btn(this.t("ui.undo"), "ph-arrow-counter-clockwise", () => history?.undo?.(), {disabled: !history?.canUndo?.()}),
                    this._btn(this.t("ui.redo"), "ph-arrow-clockwise", () => history?.redo?.(), {disabled: !history?.canRedo?.()}),
                    this._btn(this.t("menu.copy"), "ph-copy", () => m.copy(layer), {disabled: !layer.selection.size}),
                    this._btn(this.t("ui.pasteN", {count: m.clipboardSize}), "ph-clipboard", () => m.paste(layer),
                        {disabled: !m.clipboardSize || !m.editingEnabled}),
                    this._btn(this.t("menu.delete"), "ph-trash", () => layer.removeSelection(),
                        {disabled: !layer.selection.size || !m.editingEnabled, danger: true}))),
            this._section(this.t("ui.tools.behaviour"),
                this._toggle(this.t("ui.visible"), m.visible, v => m.setVisible(v)),
                this._toggle(this.t("ui.interactive"), m.interactionEnabled, v => m.setInteractionEnabled(v)),
                this._toggle(this.t("ui.editing"), m.editingEnabled, v => m.setEditingEnabled(v)),
                this._toggle(this.t("ui.labels"), s.showLabels, v => m.updateSettings({showLabels: v})),
                this._toggle(this.t("ui.comments"), s.commentsEnabled, v => m.updateSettings({commentsEnabled: v}))),
            this._section(this.t("ui.tools.display"),
                this._slider(this.t("ui.fillOpacity"), s.fillOpacity, 0, 1, 0.05, v => m.updateSettings({fillOpacity: v})),
                this._slider(this.t("ui.strokeOpacity"), s.strokeOpacity, 0, 1, 0.05, v => m.updateSettings({strokeOpacity: v})),
                this._slider(this.t("ui.strokeWidth"), s.strokePx, 0.5, 8, 0.5, v => m.updateSettings({strokePx: v})),
                this._slider(this.t("ui.pointSize"), s.pointPx, 2, 16, 1, v => m.updateSettings({pointPx: v})),
                this._slider(this.t("ui.lod"), s.lodPx, 0.5, 16, 0.5, v => m.updateSettings({lodPx: v})),
                this._select(this.t("ui.density.label"), s.densityMode ?? "off",
                    DENSITY_MODES.map(d => [d, this.t(`ui.density.${d}`)] as [string, string]),
                    v => m.updateSettings({densityMode: v as DensityMode})),
                this._slider(this.t("ui.brushSize"), s.brushPx, 2, 120, 1, v => m.updateSettings({brushPx: v})),
                this._slider(this.t("ui.textSize"), s.textPx, 6, 64, 1, v => m.updateSettings({textPx: v}))),
        );
    }

    private _classes(layer: GLAnnotationLayer) {
        const van = (globalThis as any).van;
        const {div, input, span, button, i} = van.tags;
        const m = this.m;
        const counts = new Map<number, number>();
        for (const s of layer.store.slots()) counts.set(layer.store.preset[s], (counts.get(layer.store.preset[s]) ?? 0) + 1);
        const active = m.activePresetId();
        const rows = m.presets.all().map(p => {
            const used = counts.get(p.index) ?? 0;
            return div({class: `flex items-center gap-1 p-1 rounded ${p.presetID === active ? "bg-base-300" : ""}`},
                input({type: "radio", class: "radio radio-xs", name: "agl-active-preset", checked: p.presetID === active,
                    "aria-label": this.t("ui.classes.setActive"), onchange: () => m.setActivePreset(p.presetID)}),
                button({class: "btn btn-ghost btn-xs btn-square", title: this.t("ui.classes.visibility"),
                    "aria-label": this.t("ui.classes.visibility"),
                    onclick: () => m.presets.setVisible(p.presetID, p.visible === false)},
                    i({class: `ph-light ${p.visible === false ? "ph-eye-slash" : "ph-eye"}`})),
                input({type: "color", class: "w-6 h-6 p-0 border-0 bg-transparent cursor-pointer", value: p.color,
                    "aria-label": this.t("ui.classes.color"), disabled: !m.editingEnabled,
                    onchange: (e: any) => m.presets.update(p.presetID, {color: e.target.value})}),
                input({type: "text", class: "input input-xs input-bordered flex-1 min-w-0", value: m.presets.nameOf(p),
                    "aria-label": this.t("ui.classes.name"), disabled: !m.editingEnabled,
                    onchange: (e: any) => m.presets.update(p.presetID, {name: e.target.value})}),
                span({class: "text-[10px] font-mono opacity-60 w-14 text-right"}, used.toLocaleString()),
                button({class: "btn btn-ghost btn-xs btn-square", title: this.t("ui.classes.selectAll"),
                    "aria-label": this.t("ui.classes.selectAll"), disabled: !used,
                    onclick: () => {
                        const slots: number[] = [];
                        for (const s of layer.store.slots()) if (layer.store.preset[s] === p.index) slots.push(s);
                        layer.select(slots, "replace");
                    }}, i({class: "ph-light ph-list"})),
                button({class: "btn btn-ghost btn-xs btn-square", title: this.t("ui.classes.delete"),
                    "aria-label": this.t("ui.classes.delete"), disabled: used > 0 || !m.editingEnabled,
                    onclick: () => m.presets.remove(p.presetID)}, i({class: "ph-light ph-trash"})));
        });
        return div(
            this._section(this.t("ui.tab.classes"), ...rows),
            this._btn(this.t("ui.classes.add"), "ph-plus", () => {
                const palette = ["#e53935", "#1e88e5", "#43a047", "#fb8c00", "#8e24aa", "#00acc1", "#fdd835", "#6d4c41"];
                const p = m.presets.create(palette[m.presets.size % palette.length],
                    this.t("ui.classes.defaultName", {n: m.presets.size + 1}));
                m.setActivePreset(p.presetID);
            }, {disabled: !m.editingEnabled}),
            div({class: "text-[11px] opacity-60 mt-2"}, this.t("ui.classes.hint")));
    }

    private _layers(layer: GLAnnotationLayer) {
        const van = (globalThis as any).van;
        const {div, input, button, i, span} = van.tags;
        const m = this.m;
        const reg = layer.layers;
        const counts = new Map<number, number>();
        for (const s of layer.store.slots()) counts.set(layer.store.layer[s], (counts.get(layer.store.layer[s]) ?? 0) + 1);
        const active = reg.ensureActive().id;
        const ordered = reg.ordered().reverse();
        const rows = ordered.map(l => div({class: `flex items-center gap-1 p-1 rounded ${l.id === active ? "bg-base-300" : ""}`},
            input({type: "radio", class: "radio radio-xs", name: "agl-active-layer", checked: l.id === active,
                "aria-label": this.t("ui.layers.setActive"), onchange: () => reg.setActive(l.id)}),
            button({class: "btn btn-ghost btn-xs btn-square", title: this.t("ui.layers.visibility"),
                "aria-label": this.t("ui.layers.visibility"), onclick: () => reg.setVisible(l.id, !l.visible)},
                i({class: `ph-light ${l.visible ? "ph-eye" : "ph-eye-slash"}`})),
            input({type: "text", class: "input input-xs input-bordered flex-1 min-w-0", value: l.name,
                "aria-label": this.t("ui.layers.name"), onchange: (e: any) => reg.rename(l.id, e.target.value)}),
            input({type: "range", class: "range range-xs w-16", min: 0, max: 1, step: 0.05, value: l.opacity,
                "aria-label": this.t("ui.layers.opacity"), oninput: (e: any) => reg.setOpacity(l.id, Number(e.target.value))}),
            span({class: "text-[10px] font-mono opacity-60 w-12 text-right"}, (counts.get(l.index) ?? 0).toLocaleString()),
            button({class: "btn btn-ghost btn-xs btn-square", title: this.t("ui.layers.up"), "aria-label": this.t("ui.layers.up"),
                onclick: () => reg.move(l.id, 1)}, i({class: "ph-light ph-arrow-up"})),
            button({class: "btn btn-ghost btn-xs btn-square", title: this.t("ui.layers.down"), "aria-label": this.t("ui.layers.down"),
                onclick: () => reg.move(l.id, -1)}, i({class: "ph-light ph-arrow-down"})),
            button({class: "btn btn-ghost btn-xs btn-square", title: this.t("ui.layers.delete"), "aria-label": this.t("ui.layers.delete"),
                disabled: !m.editingEnabled || reg.ordered().length < 2,
                onclick: () => {
                    const ids: number[] = [];
                    for (const s of layer.store.slots()) if (layer.store.layer[s] === l.index) ids.push(layer.store.idOf(s));
                    if (ids.length) layer.remove(ids);
                    reg.remove(l.id);
                }}, i({class: "ph-light ph-trash"}))));
        return div(
            this._section(this.t("ui.tab.layers"), ...rows),
            this._btn(this.t("ui.layers.add"), "ph-plus", () => {
                const l = reg.create(this.t("ui.layers.defaultName", {n: reg.ordered().length + 1}));
                reg.setActive(l.id);
            }),
            div({class: "text-[11px] opacity-60 mt-2"}, this.t("ui.layers.hint")));
    }

    private _list(layer: GLAnnotationLayer) {
        const van = (globalThis as any).van;
        const {div, select, option, button, i, span} = van.tags;
        const m = this.m;
        const LIMIT = 300;
        let ids: number[];
        if (this._listMode === "selected") {
            ids = layer.selectedIds().slice(0, LIMIT * 4);
        } else if (this._listMode === "all") {
            ids = [];
            for (const id of layer.ids()) { ids.push(id); if (ids.length >= LIMIT * 4) break; }
        } else {
            const v = layer.view();
            const vb = v ? GLRenderer.viewBounds({matrix: v.m, cssW: v.cssW, cssH: v.cssH, dpr: v.dpr}) : null;
            ids = vb ? layer.query(vb, LIMIT * 4) : [];
        }
        const filter = this._listFilter;
        const recs = ids.map(id => ({id, slot: layer.store.slotOf(id)}))
            .filter(x => x.slot >= 0 && (!filter || layer.store.preset[x.slot] === m.presets.byId(filter)?.index))
            .slice(0, LIMIT);
        const selected = new Set(layer.selectedIds());
        const rows = recs.map(({id, slot}) => {
            const p = m.presets.byIndex(layer.store.preset[slot]);
            const type = KINDS.get(layer.store.type[slot]);
            return div({class: `flex items-center gap-1 px-1 rounded cursor-pointer hover:bg-base-300 ${selected.has(id) ? "bg-primary/20" : ""}`,
                onclick: (e: MouseEvent) => {
                    layer.selectIds([id], e.ctrlKey || e.metaKey ? "toggle" : "replace");
                    layer.focus(id);
                }},
                span({class: "w-3 h-3 rounded-sm shrink-0", style: `background:${p?.color ?? "#808080"}`}),
                span({class: "flex-1 truncate"}, `${m.presets.nameOf(p)} · ${kindTitle(type, k => this.t(k))}`),
                span({class: "text-[10px] font-mono opacity-50"}, `#${id}`),
                button({class: "btn btn-ghost btn-xs btn-square", title: this.t("menu.delete"), "aria-label": this.t("menu.delete"),
                    disabled: !m.editingEnabled || layer.store.isLocked(slot),
                    onclick: (e: MouseEvent) => { e.stopPropagation(); layer.remove([id]); }}, i({class: "ph-light ph-trash"})));
        });
        return div(
            div({class: "flex gap-1 mb-2"},
                select({class: "select select-xs select-bordered flex-1", "aria-label": this.t("ui.list.scope"),
                    onchange: (e: any) => { this._listMode = e.target.value; this._bump(); }},
                    ...(["viewport", "all", "selected"] as const).map(v => option({value: v, selected: this._listMode === v},
                        this.t(`ui.list.${v}`)))),
                select({class: "select select-xs select-bordered flex-1", "aria-label": this.t("ui.list.filter"),
                    onchange: (e: any) => { this._listFilter = e.target.value; this._bump(); }},
                    option({value: "", selected: !filter}, this.t("ui.list.anyClass")),
                    ...m.presets.all().map(p => option({value: p.presetID, selected: filter === p.presetID}, m.presets.nameOf(p)))),
                button({class: "btn btn-xs btn-ghost border border-base-300", title: this.t("ui.list.refresh"),
                    "aria-label": this.t("ui.list.refresh"), onclick: () => this._bump()}, i({class: "ph-light ph-arrow-clockwise"}))),
            div({class: "text-[11px] opacity-60 mb-1"},
                this.t("ui.list.showing", {shown: rows.length, total: layer.count.toLocaleString(), limit: LIMIT})),
            ...rows);
    }

    private _selection(layer: GLAnnotationLayer) {
        const van = (globalThis as any).van;
        const {div, select, option, input, textarea, button, i, span} = van.tags;
        const m = this.m;
        const ids = layer.selectedIds();
        if (!ids.length) return div({class: "opacity-60"}, this.t("ui.selection.none"));
        if (ids.length > 1) {
            return div(
                div({class: "mb-2"}, this.t("ui.selection.many", {count: ids.length})),
                this._section(this.t("menu.setClass"),
                    this._presetSelect("", id => layer.updateMany(ids, r => ({...r, presetId: id}), {label: "preset", source: "user"}), !m.editingEnabled)),
                div({class: "flex gap-1 flex-wrap"},
                    this._btn(this.t("menu.lock"), "ph-lock", () => layer.setFlags(ids, {locked: true}, {source: "user"}), {disabled: !m.editingEnabled}),
                    this._btn(this.t("menu.unlock"), "ph-lock-open", () => layer.setFlags(ids, {locked: false}, {source: "user"}), {disabled: !m.editingEnabled}),
                    this._btn(this.t("menu.makePrivate"), "ph-eye-slash", () => layer.setFlags(ids, {private: true}, {source: "user"}), {disabled: !m.editingEnabled}),
                    this._btn(this.t("menu.makePublic"), "ph-eye", () => layer.setFlags(ids, {private: false}, {source: "user"}), {disabled: !m.editingEnabled}),
                    this._btn(this.t("menu.delete"), "ph-trash", () => layer.removeSelection(), {disabled: !m.editingEnabled, danger: true})));
        }
        const id = ids[0];
        const rec = layer.get(id);
        if (!rec) return div();
        const editable = m.editingEnabled && !rec.locked && !rec.readOnly;
        const patch = (p: Partial<AnnotationRecord>) => layer.update(id, p);
        const user = (globalThis as any).XOpatUser?.instance?.();
        const comments = (rec.comments || []).filter(c => !c.removed);
        const meta = Object.entries(rec.meta || {});
        return div(
            div({class: "flex items-center gap-2 mb-2"},
                span({class: "font-bold"}, `${kindTitle(KINDS.get(rec.type), k => this.t(k))} #${id}`),
                rec.uid !== undefined ? span({class: "text-[10px] font-mono opacity-50 truncate"}, String(rec.uid)) : null,
                button({class: "btn btn-ghost btn-xs ml-auto", title: this.t("menu.focus"), "aria-label": this.t("menu.focus"),
                    onclick: () => layer.focus(id)}, i({class: "ph-light ph-crosshair"}))),
            this._section(this.t("ui.selection.measure"), div({class: "font-mono text-xs"}, layer.measure(rec) || "—")),
            this._section(this.t("menu.setClass"),
                this._presetSelect(rec.presetId, pid => patch({presetId: pid}), !editable)),
            m.layersEnabled ? this._section(this.t("menu.moveToLayer"),
                select({class: "select select-xs select-bordered w-full", disabled: !editable,
                    onchange: (e: any) => patch({layerId: e.target.value})},
                    ...layer.layers.ordered().map(l => option({value: l.id, selected: l.id === rec.layerId}, l.name)))) : null,
            rec.type === Shape.TEXT ? this._section(this.t("ui.selection.text"),
                textarea({class: "textarea textarea-bordered textarea-xs w-full", disabled: !editable,
                    onchange: (e: any) => patch({params: {...(rec.params as any), text: String(e.target.value)}})},
                    String((rec.params as any)?.text ?? ""))) : null,
            this._section(this.t("ui.selection.label"),
                input({type: "text", class: "input input-xs input-bordered w-full", value: rec.label ?? "", disabled: !editable,
                    onchange: (e: any) => patch({label: e.target.value === "" ? undefined : e.target.value})})),
            this._section(this.t("ui.selection.flags"),
                this._toggle(this.t("ui.selection.locked"), !!rec.locked, v => layer.setFlags([id], {locked: v}, {source: "user"})),
                this._toggle(this.t("ui.selection.private"), !!rec.private, v => layer.setFlags([id], {private: v}, {source: "user"})),
                rec.readOnly ? div({class: "text-[11px] opacity-60"}, this.t("ui.selection.readOnly")) : null),
            meta.length ? this._section(this.t("ui.selection.meta"),
                ...meta.map(([k, v]) => div({class: "flex gap-2 text-xs"},
                    span({class: "opacity-60 w-28 truncate"}, v.name ?? k), span({class: "flex-1 truncate"}, String(v.value))))) : null,
            this._section(this.t("ui.selection.comments", {count: comments.length}),
                ...comments.map((c: AnnotationComment) => div({class: "flex gap-1 items-start text-xs border-b border-base-300 py-1"},
                    div({class: "flex-1"},
                        div({class: "opacity-60 text-[10px]"}, `${c.author?.name ?? c.author?.id ?? this.t("ui.anonymous")}${
                            c.createdAt ? " · " + new Date(c.createdAt).toLocaleString() : ""}`),
                        div({class: "whitespace-pre-wrap break-words"}, c.content)),
                    button({class: "btn btn-ghost btn-xs btn-square", title: this.t("ui.selection.removeComment"),
                        "aria-label": this.t("ui.selection.removeComment"),
                        disabled: !m.editingEnabled || (c.author?.id !== undefined && user?.id !== undefined && c.author.id !== user.id),
                        onclick: () => patch({comments: (rec.comments || []).map(x => x.id === c.id ? {...x, removed: true} : x)})},
                        i({class: "ph-light ph-x"})))),
                div({class: "flex gap-1 mt-1"},
                    textarea({class: "textarea textarea-bordered textarea-xs flex-1", rows: 2,
                        placeholder: this.t("ui.selection.commentPlaceholder"), disabled: !m.editingEnabled,
                        oninput: (e: any) => { this._commentDraft = e.target.value; }}, this._commentDraft),
                    button({class: "btn btn-primary btn-xs", disabled: !m.editingEnabled, title: this.t("ui.selection.addComment"),
                        "aria-label": this.t("ui.selection.addComment"),
                        onclick: () => {
                            const text = this._commentDraft.trim();
                            if (!text) return;
                            this._commentDraft = "";
                            const c: AnnotationComment = {
                                id: `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
                                content: text,
                                createdAt: new Date().toISOString(),
                                author: user?.id ? {id: user.id, name: user.name} : undefined,
                            };
                            patch({comments: [...(rec.comments || []), c]});
                        }}, i({class: "ph-light ph-chat-circle"})))),
            div({class: "flex gap-1 flex-wrap"},
                this._btn(this.t("menu.copy"), "ph-copy", () => m.copy(layer)),
                this._btn(this.t("menu.delete"), "ph-trash", () => layer.removeSelection(), {disabled: !editable, danger: true})));
    }

    private _data(layer: GLAnnotationLayer) {
        const van = (globalThis as any).van;
        const {div, select, option, input} = van.tags;
        const m = this.m;
        const U = (globalThis as any).UTILITIES;
        // Only the fabric engine itself: the legacy-API layer over this module is
        // `OSDAnnotations` too, and copying from it would copy this module into itself.
        const legacy = (globalThis as any).OSDAnnotations?.engine === "fabric" ? (globalThis as any).OSDAnnotations : undefined;
        const doImport = (replace: boolean) => U?.uploadFile?.(async (content: unknown) => {
            if (content instanceof Error) { dialog(this.t("ui.data.importFailed", {error: content.message}), "error"); return; }
            try {
                const t0 = performance.now();
                const r = await m.importInto(layer, content, replace);
                dialog(this.t("ui.data.imported", {added: r.added.toLocaleString(), skipped: r.skipped,
                    ms: Math.round(performance.now() - t0)}));
            } catch (e: any) {
                m.log("error", "[annotations-gl] import failed", e);
                dialog(this.t("ui.data.importFailed", {error: e?.message ?? String(e)}), "error");
            }
        }, ".json,.geojson,application/json,application/geo+json", "text");
        const doExport = async () => {
            try {
                const ids = this._exportScope === "selected" ? layer.selectedIds() : undefined;
                const text = await m.encode(layer, this._exportFormat, ids);
                const ext = this._exportFormat === "geo-json" ? ".xo.geo.json" : ".json";
                U?.downloadAsFile?.(`annotations-gl${ext}`, text);
            } catch (e: any) {
                m.log("error", "[annotations-gl] export failed", e);
                dialog(this.t("ui.data.exportFailed", {error: e?.message ?? String(e)}), "error");
            }
        };
        const fromLegacy = async () => {
            try {
                const mod = legacy?.instance?.();
                const wrapper = mod?.getFabric?.(layer.viewer);
                if (!wrapper?.export) { dialog(this.t("ui.data.legacyMissing"), "warn"); return; }
                const text = await wrapper.export({format: "native"}, true, true);
                const r = await m.importInto(layer, text, false);
                dialog(this.t("ui.data.imported", {added: r.added.toLocaleString(), skipped: r.skipped, ms: 0}));
            } catch (e: any) {
                m.log("error", "[annotations-gl] copy from annotations module failed", e);
                dialog(this.t("ui.data.importFailed", {error: e?.message ?? String(e)}), "error");
            }
        };
        const generate = () => {
            const n = Math.max(1, Math.min(20_000_000, Math.floor(this._genCount)));
            const t0 = performance.now();
            layer.generate(n, this._genKind, (Date.now() & 0xffff) + 1);
            dialog(this.t("ui.data.generated", {count: n.toLocaleString(), ms: Math.round(performance.now() - t0)}));
        };
        return div(
            this._section(this.t("ui.data.import"),
                div({class: "flex gap-1 flex-wrap"},
                    this._btn(this.t("ui.data.importAdd"), "ph-upload-simple", () => doImport(false), {disabled: !m.editingEnabled}),
                    this._btn(this.t("ui.data.importReplace"), "ph-upload-simple", () => doImport(true), {disabled: !m.editingEnabled}),
                    legacy ? this._btn(this.t("ui.data.fromLegacy"), "ph-database", fromLegacy, {disabled: !m.editingEnabled}) : null)),
            this._section(this.t("ui.data.export"),
                div({class: "flex gap-1 mb-1"},
                    select({class: "select select-xs select-bordered flex-1", "aria-label": this.t("ui.data.format"),
                        onchange: (e: any) => { this._exportFormat = e.target.value; }},
                        option({value: "native", selected: this._exportFormat === "native"}, this.t("formats.native")),
                        option({value: "geo-json", selected: this._exportFormat === "geo-json"}, this.t("formats.geoJson"))),
                    select({class: "select select-xs select-bordered flex-1", "aria-label": this.t("ui.data.scope"),
                        onchange: (e: any) => { this._exportScope = e.target.value; }},
                        option({value: "all", selected: this._exportScope === "all"}, this.t("ui.data.scopeAll")),
                        option({value: "selected", selected: this._exportScope === "selected"}, this.t("ui.data.scopeSelected")))),
                this._btn(this.t("ui.data.download"), "ph-download-simple", doExport)),
            this._section(this.t("ui.data.generate"),
                div({class: "flex gap-1 mb-1"},
                    input({type: "number", class: "input input-xs input-bordered w-28", min: 1, max: 20000000, value: this._genCount,
                        "aria-label": this.t("ui.data.count"), onchange: (e: any) => { this._genCount = Number(e.target.value) || 1; }}),
                    select({class: "select select-xs select-bordered flex-1", "aria-label": this.t("ui.data.kind"),
                        onchange: (e: any) => { this._genKind = e.target.value; }},
                        ...(["polygon", "rect", "point"] as const).map(k => option({value: k, selected: this._genKind === k},
                            this.t(`shape.${k}`))))),
                this._btn(this.t("ui.data.generateRun"), "ph-plus", generate, {disabled: !m.editingEnabled}),
                div({class: "text-[11px] opacity-60 mt-1"}, this.t("ui.data.generateHint"))),
            this._section(this.t("ui.data.danger"),
                this._btn(this.t("ui.data.clear"), "ph-trash", () => {
                    if ((globalThis as any).confirm?.(this.t("ui.data.clearConfirm", {count: layer.count.toLocaleString()}))) layer.clearAll();
                }, {danger: true, disabled: !m.editingEnabled || !layer.count})));
    }
}
