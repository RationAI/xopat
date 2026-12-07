import {framed, icon, iconButton, tags, toast} from "../env";
import type {GLLayer, Host} from "../env";
import type {PresetController} from "../presets/controller";
import type {MenuItem} from "../actions";
import {MeasurementEngine, RUN_LIMIT, micronsPerPixel, rasterizeRings} from "./engine";
import {deriveTissueRatio, tissueAvailable} from "./tissue";
import type {SamplingConfig, Scope, SkipReason, Source} from "./engine";
import type {Channel} from "./stats";
import {EMPTY, TABLE_COLUMNS, pct, reasonText, rowsToCsv, samplingSummary, statRows, tableRow} from "./format";
import type {TableRow} from "./format";

const {div, span, button, select, option, input, label, table, thead, tbody, tr, th, td, p} = tags;

/** What one side of a comparison stands for. */
export type Operand = {kind: "ids"; ids: number[]} | {kind: "preset"; presetId: string} | {kind: "all"};
type Operation = "areaRatio" | "composition" | "distance";

/** A comparison reads at most this many annotations of a class or of the slide; past it the result says so. */
const OPERAND_LIMIT = 50_000;
/** Rows a table shows; the scope may hold more. */
const TABLE_LIMIT = 500;

/**
 * Measurements of annotations: a small window per annotation (geometry and
 * sampled pixel statistics) and a panel for comparing regions with each other,
 * a class or everything, and for measuring many into a table.
 */
export class Measurements {
    readonly engine: MeasurementEngine;
    private _popover: any = null;
    private _popoverBody!: HTMLElement;
    private _popoverTarget: {layer: GLLayer; id: number} | null = null;
    private _panel: any = null;
    private _panelBody!: HTMLElement;
    private _layer: GLLayer | undefined;
    private _a: Operand | null = null;
    private _b: Operand | null = null;
    private _op: Operation = "areaRatio";
    private _scope: Scope["kind"] = "selection";
    private _progress: {done: number; total: number} | null = null;
    private _notes: string[] = [];
    private _busy = false;
    private readonly _repaint = framed(() => { this._renderPopover(); this._renderPanel(); });

    constructor(private readonly host: Host, private readonly presets: PresetController) {
        this.engine = new MeasurementEngine({rasterize: rasterizeRings, onUpdated: () => this._repaint()});
        const gl = host.gl;
        const onChange = (e: any) => {
            if (!this._popover && !this._panel) return;
            if (e?.kind === "removed" || e?.kind === "cleared") this._prune();
            this._repaint();
        };
        gl.addHandler("change", onChange);
        const ui = (globalThis as any).USER_INTERFACE;
        ui.AppBar.Tools.register(`${host.id}.measurements`, {
            section: "annotations", sectionTitle: host.t("menu.title"), icon: "ph-chart-bar-horizontal",
            label: host.t("measure.panelTitle"), onClick: () => this.openPanel(),
        });
        const menu = (globalThis as any).CanvasContextMenu;
        // Below the annotation actions (20), so these entries follow them.
        menu?.register?.(`${host.id}-measurements`, (ctx: any) => this._menu(ctx), 15);
        host.onDispose(() => {
            gl.removeHandler("change", onChange);
            ui.AppBar.Tools.unregister?.(`${host.id}.measurements`);
            menu?.unregister?.(`${host.id}-measurements`);
            this.engine.cancel();
            this._popover?.close?.();
            this._panel?.close?.();
        });
    }

    private t(key: string, options?: Record<string, unknown>): string {
        return this.host.t(key, options);
    }

    private _label(layer: GLLayer, id: number): string {
        return `${layer.describe(id) || this.t("measure.unclassified")} #${id}`;
    }

    private _window(id: string, title: string, width: number, height: number, body: Node): any {
        const win = new UI.FloatingWindow({id: `${this.host.id}-${id}`, title, width, height, closable: true}, body);
        USER_INTERFACE.addHtml(win, this.host.id);
        (globalThis as any).USER_INTERFACE.AppBar.Chrome?.register?.(`${this.host.id}-${id}`, {
            is: () => !!win.isOpened?.(), on: () => win.open(), off: () => win.close(),
        });
        return win;
    }

    /** Operands and the popover let go of annotations that no longer exist. */
    private _prune() {
        const layer = this._layer;
        const live = (op: Operand | null): Operand | null => {
            if (!op || op.kind !== "ids" || !layer) return op;
            const ids = op.ids.filter(id => layer.rowOf(id));
            return ids.length ? {kind: "ids", ids} : null;
        };
        this._a = live(this._a);
        this._b = live(this._b);
        const t = this._popoverTarget;
        if (t && !t.layer.rowOf(t.id)) { this._popoverTarget = null; this._popover?.close?.(); }
    }

    // ------------------------------------------------------------ context menu

    private _menu(ctx: any): MenuItem[] | null {
        const gl = this.host.gl;
        const layer = gl.layerFor(ctx?.viewer);
        if (!layer || !gl.visible) return null;
        const ev = ctx.event;
        const at = (ctx.source ?? "canvas") === "canvas" && ev && Number.isFinite(ev.clientX) ? layer.imagePointFromClient(ev.clientX, ev.clientY) : null;
        const id: number | undefined = typeof ctx.active === "number" ? ctx.active : at ? layer.hitTest(at.x, at.y)[0] : layer.selectedIds().slice(-1)[0];
        if (id === undefined) return null;
        return [{title: this.t("measure.menuRoot"), icon: "ph-chart-bar-horizontal", children: [
            {title: this.t("measure.view"), icon: "ph-list-numbers", action: () => this.openPopover(layer, id)},
            {title: this.t("measure.measurePixels"), icon: "ph-scan", action: () => { this.openPopover(layer, id); this.measure(layer, id); }},
            tissueAvailable()
                ? {title: this.t("measure.tissueRatio"), icon: "ph-circles-three", action: () => this.tissueRatio(layer, id)}
                : {title: this.t("measure.tissueUnavailable"), icon: "ph-circles-three", disabled: true, containerCss: "opacity-50 pointer-events-none"},
            {title: this.t("measure.openPanel"), icon: "ph-arrows-left-right", action: () => this.openPanel(layer, id)},
        ]}];
    }

    /** Outline the tissue around one annotation and say what share of it the annotation covers. */
    async tissueRatio(layer: GLLayer, id: number) {
        if (this._busy) return;
        this._busy = true;
        this._repaint();
        try {
            const r = await deriveTissueRatio(this.engine, layer, id);
            if (r.reason) {
                const known: Record<string, string> = {"no-pathology": "measure.tissueUnavailable",
                    "no-image": "measure.reason.noImage", "tissue-empty": "measure.tissueEmpty", "not-area": "measure.tissueNotArea"};
                toast(known[r.reason] ? this.t(known[r.reason]) : this.t("measure.tissueFailed", {error: r.reason}), "warn", 6000, layer.viewer);
                return;
            }
            const text = this.t("measure.tissueResult", {ratio: pct(r.ratio), islands: r.islands.length});
            layer.setDisplayValue([id], text);
            toast(text, "info", 6000, layer.viewer);
        } finally {
            this._busy = false;
            this._repaint();
        }
    }

    // ------------------------------------------------------------ sampling

    /** Sample one annotation's pixels (mean, % positive, objects, density) and say why when nothing came of it. */
    async measure(layer: GLLayer, id: number): Promise<SkipReason | null> {
        if (this._busy) return null;
        this._busy = true;
        this._repaint();
        try {
            const {reason} = await this.engine.computeFor(layer, id, {includeComponents: true});
            if (reason) toast(reasonText((k, o) => this.t(k, o), reason), "warn", 6000, layer.viewer);
            return reason;
        } finally {
            this._busy = false;
            this._repaint();
        }
    }

    // ------------------------------------------------------------ popover

    openPopover(layer: GLLayer, id: number) {
        this._popoverTarget = {layer, id};
        if (!this._popover) {
            this._popoverBody = div({class: "flex flex-col gap-2 p-2 text-sm", style: "min-width:260px"});
            this._popover = this._window("measure-popover", this.t("measure.popoverTitle"), 320, 400, this._popoverBody);
        }
        if (!this._popover.isOpened?.()) this._popover.open();
        this._renderPopover();
    }

    private _renderPopover() {
        const target = this._popoverTarget;
        if (!this._popover?.isOpened?.() || !target) return;
        const {layer, id} = target;
        if (!layer.rowOf(id)) return;
        const cfg = this.engine.lastConfig;
        const rows = statRows(this.engine, layer, id, cfg, (k, o) => this.t(k, o));
        const section = (title: string, hint: string, group: "geometry" | "pixels") => div({class: "flex flex-col gap-1"},
            div({class: "text-[10px] uppercase font-bold opacity-50", title: hint}, title),
            ...rows.filter(r => r.group === group).map(r => div({class: "flex justify-between gap-3", title: r.help},
                span({class: "opacity-70"}, r.label),
                span({class: `font-mono ${r.computed ? "" : "opacity-40"}`}, r.value))));
        const summary = samplingSummary(this.engine, layer, id, cfg, (k, o) => this.t(k, o));
        this._popoverBody.replaceChildren(
            div({class: "text-xs opacity-70 truncate"}, this._label(layer, id)),
            section(this.t("measure.sectionGeometry"), this.t("measure.geometryHint"), "geometry"),
            section(this.t("measure.sectionPixels"), this.t("measure.pixelsHint"), "pixels"),
            div({class: "text-xs opacity-60", title: this.t("measure.sampledHint")}, summary || this.t("measure.notSampled")),
            div({class: "flex gap-2 pt-1"},
                button({type: "button", class: "btn btn-sm btn-primary flex-1", disabled: this._busy, title: this.t("measure.measureHint"),
                    onclick: () => this.measure(layer, id)}, this._busy ? this.t("measure.measuring") : this.t("measure.measure")),
                button({type: "button", class: "btn btn-sm flex-1", title: this.t("measure.openPanelHint"),
                    onclick: () => this.openPanel(layer, id)}, this.t("measure.compare"))));
    }

    // ------------------------------------------------------------ panel

    openPanel(layer?: GLLayer, id?: number) {
        this._layer = layer ?? this.host.gl.activeLayer();
        if (id !== undefined) this._a = {kind: "ids", ids: [id]};
        else if (!this._a && this._layer?.selectedCount) this._a = {kind: "ids", ids: this._layer.selectedIds()};
        if (!this._panel) {
            this._panelBody = div({class: "flex flex-col gap-3 p-2 text-sm overflow-y-auto h-full", style: "min-width:340px"});
            this._panel = this._window("measure-panel", this.t("measure.panelTitle"), 460, 620, this._panelBody);
        }
        if (!this._panel.isOpened?.()) this._panel.open();
        this._renderPanel();
    }

    private _describe(layer: GLLayer, op: Operand | null): string {
        if (!op) return this.t("measure.pickHint");
        if (op.kind === "all") return this.t("measure.allAnnotations");
        if (op.kind === "preset") return this.t("measure.classSet", {name: this.presets.nameOf(this.host.gl.presets.byId(op.presetId))});
        return op.ids.length === 1 ? this._label(layer, op.ids[0]) : this.t("measure.selectedCount", {count: op.ids.length});
    }

    /** Ids an operand stands for, capped; `more` says the cap cut something off. */
    private _ids(layer: GLLayer, op: Operand): {ids: number[]; more: boolean} {
        if (op.kind === "ids") return {ids: op.ids.filter(id => layer.rowOf(id)), more: false};
        const found = layer.find({...(op.kind === "preset" ? {presetId: op.presetId} : {}), limit: OPERAND_LIMIT});
        return {ids: found.ids, more: found.total > found.ids.length};
    }

    private async _pick(slot: "a" | "b") {
        const layer = this._layer;
        if (!layer) return;
        const picked = await this.host.gl.requestSelection({message: this.t("measure.pickArmed"), viewer: layer.viewer});
        if (!picked) return;
        const op: Operand = {kind: "ids", ids: [picked.id]};
        if (slot === "a") this._a = op; else this._b = op;
        this._renderPanel();
    }

    private _operandMenu(e: MouseEvent, slot: "a" | "b") {
        const layer = this._layer;
        if (!layer) return;
        const set = (op: Operand | null) => { if (slot === "a") this._a = op; else this._b = op; this._renderPanel(); };
        const selected = layer.selectedIds();
        const items: MenuItem[] = [
            {title: this.t("measure.pickTooltip"), icon: "ph-crosshair", action: () => { this._pick(slot); }},
            {title: this.t(selected.length ? "measure.menuSelection" : "measure.menuSelectionNone"), icon: "ph-selection", disabled: !selected.length,
                containerCss: selected.length ? "" : "opacity-40 pointer-events-none", action: () => set({kind: "ids", ids: selected})},
        ];
        // A subject is one thing or a few; "a whole class" or "everything" only makes sense to compare against.
        if (slot === "b") {
            items.push({title: this.t("measure.allAnnotations"), icon: "ph-stack", action: () => set({kind: "all"})},
                ...this.presets.all().map(pr => ({title: this.t("measure.classSet", {name: this.presets.nameOf(pr)}), icon: "ph-tag",
                    action: () => set({kind: "preset" as const, presetId: pr.presetID})})));
        }
        items.push({title: this.t("measure.clearOperand"), icon: "ph-x", action: () => set(null)});
        (globalThis as any).ContextMenu.open(e, items);
    }

    private _chip(layer: GLLayer, slot: "a" | "b"): HTMLElement {
        const op = slot === "a" ? this._a : this._b;
        return div({class: "join flex-1 min-w-0"},
            button({type: "button", class: `join-item btn btn-sm flex-1 min-w-0 justify-start normal-case font-normal ${op ? "" : "opacity-60"}`,
                    title: this.t("measure.menuPickTarget"), onclick: (e: MouseEvent) => this._operandMenu(e, slot),
                    onmouseenter: () => { if (op?.kind === "ids" && op.ids.length === 1) layer.highlight(op.ids[0]); },
                    onmouseleave: () => layer.highlight(null)},
                span({class: "truncate"}, this._describe(layer, op))),
            button({type: "button", class: "join-item btn btn-sm btn-square", title: this.t("measure.pickTooltip"), "aria-label": this.t("measure.pickTooltip"),
                onclick: () => this._pick(slot)}, icon("ph-crosshair")));
    }

    private _result(layer: GLLayer): Node {
        const a = this._a, b = this._b;
        if (!a) return span({class: "opacity-60"}, this.t("measure.pickSubjectFirst"));
        const A = this._ids(layer, a);
        if (!A.ids.length) return span({class: "opacity-60"}, this.t("measure.pickSubjectFirst"));
        const note = (more: boolean) => (more ? span({class: "text-xs opacity-60"}, this.t("measure.truncated", {limit: OPERAND_LIMIT})) : null);
        if (this._op === "composition") {
            // Only what touches the region's box can have its centre inside it: an indexed query, not a scan.
            const box = layer.bbox(A.ids[0]);
            const candidates = box ? layer.find({bounds: box, limit: OPERAND_LIMIT}) : {ids: [], total: 0};
            const res = this.engine.composition(layer, A.ids[0], candidates.ids);
            if (!res || !res.rows.length) return span({class: "opacity-60"}, this.t("measure.compositionEmpty"));
            return div({class: "flex flex-col"}, ...res.rows.map(r => div({class: "flex justify-between gap-2 border-b border-base-300 py-0.5"},
                    span(this.presets.nameOf(this.host.gl.presets.byId(r.presetId)), span({class: "opacity-50"}, ` ×${r.count}`)),
                    span({class: "font-mono"}, `${r.areaLabel} · ${pct(r.fractionOfParent)}`))),
                note(candidates.total > candidates.ids.length));
        }
        if (!b) return span({class: "opacity-60"}, this.t("measure.pickOperandB"));
        const B = this._ids(layer, b);
        if (this._op === "distance") {
            const res = this.engine.nearestDistance(layer, A.ids, B.ids);
            return div({class: "flex flex-col"},
                span({class: "font-mono"}, res ? this.t("measure.distanceResult", {d: res.distanceLabel}) : this.t("measure.distanceNa")),
                note(B.more));
        }
        const r = this.engine.areaRatio(layer, A.ids, B.ids);
        return div({class: "flex flex-col"},
            span({class: "font-mono"}, Number.isFinite(r.ratio) ? this.t("measure.ratioResult", {ratio: r.ratio.toFixed(4), pct: (r.ratio * 100).toFixed(1)}) : this.t("measure.ratioNa")),
            note(B.more));
    }

    private _rows(layer: GLLayer): {rows: TableRow[]; total: number} {
        const found = this.engine.collect(layer, {kind: this._scope} as Scope, TABLE_LIMIT);
        return {rows: found.ids.map(id => tableRow(this.engine, layer, id, this.engine.lastConfig, this._label(layer, id))), total: found.total};
    }

    private async _runBatch(layer: GLLayer) {
        const t = (k: string, o?: Record<string, unknown>) => this.t(k, o);
        this._notes = [];
        this._progress = {done: 0, total: 0};
        this._renderPanel();
        const res = await this.engine.run(layer, {scope: {kind: this._scope} as Scope, includeComponents: true,
            onProgress: (done, total) => { this._progress = {done, total}; this._repaint(); }});
        this._progress = null;
        if (res.tooMany) this._notes.push(t("measure.tooMany", {count: res.total, limit: RUN_LIMIT}));
        if (res.aborted) this._notes.push(reasonText(t, "aborted"));
        for (const [reason, count] of res.skipped) this._notes.push(reasonText(t, reason, count));
        this._renderPanel();
    }

    private _copyCsv(rows: TableRow[]) {
        const text = rowsToCsv(rows, (k, o) => this.t(k, o));
        navigator.clipboard?.writeText(text).then(
            () => toast(this.t("measure.csvCopied"), "info", 3000),
            () => toast(this.t("measure.csvFailed"), "warn", 4000));
    }

    private _advanced(): HTMLElement {
        const cfg = this.engine.lastConfig;
        const set = (patch: Partial<SamplingConfig>) => { this.engine.mergeConfig(patch); this._renderPanel(); };
        const row = (text: string, control: unknown) => label({class: "flex items-center gap-2 text-xs"}, span({class: "w-20 opacity-70 shrink-0"}, text), control);
        const sources: Source[] = ["rendered", "background-raw"];
        const channels: Channel[] = ["V", "L", "R", "G", "B"];
        const auto = cfg.threshold === "auto";
        return div({class: "flex flex-col gap-1"},
            row(this.t("measure.sourceLabel"), select({class: "select select-bordered select-xs flex-1", onchange: (e: any) => set({source: e.target.value})},
                sources.map(s => option({value: s, selected: cfg.source === s}, this.t(s === "rendered" ? "measure.source.rendered" : "measure.source.background"))))),
            row(this.t("measure.channelLabel"), select({class: "select select-bordered select-xs flex-1", onchange: (e: any) => set({channel: e.target.value})},
                channels.map(c => option({value: c, selected: cfg.channel === c}, this.t(`measure.channels.${c}`))))),
            row(this.t("measure.thresholdLabel"), div({class: "flex items-center gap-2 flex-1"},
                label({class: "flex items-center gap-1"},
                    input({type: "checkbox", class: "checkbox checkbox-xs", checked: auto, onchange: (e: any) => set({threshold: e.target.checked ? "auto" : 128})}),
                    span(this.t("measure.thresholdAuto"))),
                input({type: "number", class: "input input-bordered input-xs w-20", min: 0, max: 255, step: 1, disabled: auto,
                    value: auto ? "" : String(cfg.threshold), "aria-label": this.t("measure.thresholdLabel"),
                    onchange: (e: any) => { const n = Number(e.target.value); if (Number.isFinite(n)) set({threshold: Math.max(0, Math.min(255, n))}); }}))),
            row(this.t("measure.targetMpp"), div({class: "flex items-center gap-1 flex-1"},
                input({type: "number", class: "input input-bordered input-xs w-20", min: 0.05, max: 64, step: 0.05, value: String(cfg.targetMpp),
                    "aria-label": this.t("measure.targetMpp"), onchange: (e: any) => { const n = Number(e.target.value); if (n > 0) set({targetMpp: n}); }}),
                span({class: "opacity-60"}, "µm/px"))));
    }

    private _renderPanel() {
        const layer = this._layer;
        if (!this._panel?.isOpened?.() || !layer) return;
        const mpp = micronsPerPixel(layer.viewer);
        const heading = (text: string) => div({class: "text-[10px] uppercase font-bold opacity-50"}, text);
        const ops: Operation[] = ["areaRatio", "composition", "distance"];
        const scopes: Scope["kind"][] = ["selection", "visible", "all"];
        const {rows, total} = this._rows(layer);
        const cfg = this.engine.lastConfig;
        const running = this.engine.running;
        this._panelBody.replaceChildren(
            div({class: "text-xs opacity-60"}, this.t("measure.slideInfo", {
                name: (globalThis as any).APPLICATION_CONTEXT?.referencedName?.() || EMPTY,
                mpp: mpp ? `${mpp.toFixed(3)} µm/px` : this.t("measure.noCalibration")})),
            div({class: "flex flex-col gap-1"},
                heading(this.t("measure.sectionCompare")),
                div({class: "flex items-center gap-1"},
                    this._chip(layer, "a"),
                    select({class: "select select-bordered select-sm", "aria-label": this.t("measure.sectionCompare"),
                            onchange: (e: any) => { this._op = e.target.value; this._renderPanel(); }},
                        ops.map(o => option({value: o, selected: this._op === o}, this.t(`measure.op.${o}`)))),
                    this._op === "composition" ? null : this._chip(layer, "b"),
                    iconButton("ph-arrows-left-right", this.t(this._op === "composition" ? "measure.swapNotForComposition" : "measure.swapOperands"), () => {
                        if (this._op === "composition" || this._b?.kind !== "ids") return;
                        [this._a, this._b] = [this._b, this._a];
                        this._renderPanel();
                    })),
                div({class: "bg-base-200 rounded p-2 text-xs"}, this._result(layer))),
            div({class: "flex flex-col gap-1"},
                div({class: "flex items-center gap-2"},
                    heading(this.t("measure.sectionBatch", {scope: this.t(`measure.scope.${this._scope}`), count: total})),
                    span({class: "flex-1"}),
                    select({class: "select select-bordered select-xs", "aria-label": this.t("measure.scopeLabel"),
                            onchange: (e: any) => { this._scope = e.target.value; this._renderPanel(); }},
                        scopes.map(s => option({value: s, selected: this._scope === s}, this.t(`measure.scope.${s}`))))),
                div({class: "flex items-center gap-2"},
                    running
                        ? button({type: "button", class: "btn btn-xs", onclick: () => this.engine.cancel()}, $.t("common.cancel"))
                        : button({type: "button", class: "btn btn-xs btn-primary", disabled: !total, onclick: () => this._runBatch(layer)},
                            this.t("measure.measureAll", {count: total})),
                    this._progress ? span({class: "text-xs opacity-70"}, this.t("measure.progress", this._progress)) : null,
                    span({class: "flex-1"}),
                    button({type: "button", class: "btn btn-xs btn-ghost", disabled: !rows.length, onclick: () => this._copyCsv(rows)}, this.t("measure.exportCsv"))),
                ...this._notes.map(n => div({class: "text-xs text-warning"}, n)),
                rows.length
                    ? div({class: "overflow-x-auto"}, table({class: "table table-xs"},
                        thead(tr(TABLE_COLUMNS.map(c => th(this.t(`measure.col.${c}`))))),
                        tbody(rows.map(r => tr({class: "hover cursor-pointer", onclick: () => { layer.selectIds([r.id]); layer.focus(r.id); },
                                onmouseenter: () => layer.highlight(r.id), onmouseleave: () => layer.highlight(null)},
                            TABLE_COLUMNS.map(c => td({class: c === "label" ? "" : "font-mono"}, r[c])))))),
                        total > rows.length ? div({class: "text-xs opacity-60"}, this.t("measure.tableTruncated", {shown: rows.length, total})) : null)
                    : p({class: "text-xs opacity-60"}, this.t("measure.noResults")),
                div({class: "text-xs opacity-60"}, cfg.threshold === "auto"
                    ? this.t("measure.thresholdNoteAuto", {channel: this.t(`measure.channels.${cfg.channel}`)})
                    : this.t("measure.thresholdNoteFixed", {value: cfg.threshold, channel: this.t(`measure.channels.${cfg.channel}`)}))),
            div({class: "flex flex-col gap-1"}, heading(this.t("measure.sectionAdvanced")), this._advanced()));
    }
}
