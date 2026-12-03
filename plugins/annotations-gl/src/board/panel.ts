import {framed, icon, iconButton, tags} from "../env";
import type {GLLayer, Host} from "../env";
import type {AnnotationActions, MenuItem} from "../actions";
import {BULK_LIMIT} from "../actions";
import type {PresetController} from "../presets/controller";
import type {ViewerPanel} from "../side-menu";
import {BoardModel} from "./model";
import type {Listing, Row} from "./model";
import {VirtualList} from "./virtual-list";
import {openFilterModal} from "./filter-modal";

const {div, span, input, button} = tags;

const ROW_HEIGHT = 30;
/** A search shows at most this many matches; the rest is one "refine your search" row. */
const SEARCH_LIMIT = 500;
const LABEL_ICON: Record<string, string> = {area: "ph-square", length: "ph-ruler", angle: "ph-angle"};

export interface BoardOptions {
    /** Selecting a row zooms onto the annotation (false: only pans to it). */
    focusWithZoom: boolean;
    /** Tell the plugin's listeners a row was picked. */
    onPick(id: number, event: MouseEvent): void;
}

/**
 * The annotation list of one viewer: layers, their annotations in stacking
 * order, search, filters and bulk actions on the selection.
 *
 * It never walks the annotations to draw itself. The engine hands it typed
 * listings, the row model lays them out, and only the rows on screen exist as
 * nodes. While the tab is closed it does no work at all: changes mark it stale
 * and it catches up when it is shown.
 */
export class BoardPanel implements ViewerPanel {
    private readonly layer: GLLayer | undefined;
    private readonly model = new BoardModel();
    private readonly list: VirtualList;
    private readonly _listings = new Map<string, Listing>();
    private readonly _expanded = new Set<string>();
    private readonly _areas = new Map<string, {rev: string; text: string | null}>();
    private _areaJob = 0;
    private _root: HTMLElement | null = null;
    private _header!: HTMLElement;
    private _searchPanel!: HTMLElement;
    private _searchInput!: HTMLInputElement;
    private _badges!: HTMLElement;
    private _strip!: HTMLElement;
    private _rev = "";
    private _search = "";
    private _searchOpen = false;
    private _anchor: number | null = null;
    private _renaming: string | null = null;
    private _stale = true;
    private _destroyed = false;
    private _observer: IntersectionObserver | null = null;
    private readonly _offs: (() => void)[] = [];
    private readonly _update = framed(() => this._sync());

    constructor(private readonly host: Host, private readonly viewer: any, private readonly presets: PresetController,
                private readonly actions: AnnotationActions, private readonly options: BoardOptions) {
        this.layer = host.gl.layerFor(viewer);
        this.list = new VirtualList({rowHeight: ROW_HEIGHT, class: "flex-1 min-h-0", render: index => this._renderRow(index)});
        // A press on the empty part of the list lets go of the selection.
        this.list.el.addEventListener("pointerdown", e => {
            if (this._renaming || (e.target as HTMLElement).closest("[data-row]")) return;
            if (this.layer?.selectedCount) this.layer.selectIds([]);
        });
        const gl = host.gl;
        const mine = (e: any) => { if (!e?.layer || e.layer === this.layer) this._update(); };
        for (const name of ["change", "annotation-filter-change", "state"]) {
            gl.addHandler(name, mine);
            this._offs.push(() => gl.removeHandler(name, mine));
        }
        this._offs.push(presets.on(this._update));
    }

    private t(key: string, options?: Record<string, unknown>): string {
        return this.host.t(key, options);
    }

    // ------------------------------------------------------------ ViewerPanel

    create(): Node {
        if (this._root) return this._root;
        this._header = div({class: "flex items-center justify-between gap-1 px-2"});
        this._badges = div({class: "flex flex-wrap gap-1 items-center"});
        this._searchInput = input({
            type: "search", class: "input input-xs input-bordered w-full", placeholder: this.t("board.searchPlaceholder"),
            "aria-label": this.t("board.searchPlaceholder"),
            oninput: (e: any) => { this._search = String(e.target.value || ""); this._update(); },
        });
        this._searchPanel = div({class: "hidden flex flex-col gap-1 px-2 py-1"},
            this._searchInput,
            div({class: "flex items-center gap-2"},
                span({class: "text-[10px] uppercase font-bold opacity-50"}, this.t("filters.title")),
                button({type: "button", class: "btn btn-xs btn-ghost gap-1", onclick: () => this.layer && openFilterModal(this.host, this.layer)},
                    icon("ph-funnel", "text-xs"), this.t("filters.button")),
                this._badges));
        this._strip = div({class: "hidden flex items-center gap-1 px-2 py-1 bg-base-200 rounded text-xs"});
        const root: HTMLElement = div({class: "flex flex-col w-full h-full min-h-0 gap-1", "data-annotations-gl-board": this.viewer?.id ?? ""},
            this._header, this._searchPanel, this._strip, this.list.el);
        this._root = root;
        // The list does nothing while its tab is closed; it catches up when shown.
        if (typeof IntersectionObserver === "function") {
            this._observer = new IntersectionObserver(entries => {
                if (entries.some(e => e.isIntersecting) && this._stale) this._sync();
            });
            this._observer.observe(root);
        }
        this._update();
        return root;
    }

    refresh() {
        this._rev = "";
        this._update();
    }

    destroy() {
        this._destroyed = true;
        this._observer?.disconnect();
        if (this._areaJob) clearTimeout(this._areaJob);
        for (const off of this._offs.splice(0)) off();
        this.list.destroy();
        this._root?.remove();
        this._root = null;
    }

    // ------------------------------------------------------------ sync

    private _shown(): boolean {
        return !!this._root && this._root.isConnected && this._root.offsetParent !== null;
    }

    private _sync() {
        const layer = this.layer;
        if (this._destroyed || !layer || !this._root) return;
        if (!this._shown()) { this._stale = true; return; }
        this._stale = false;
        const query = this._searchOpen ? this._search.trim() : "";
        const rev = `${layer.dataRevision}|${query}|${Array.from(this._expanded).join(",")}`;
        if (rev !== this._rev) {
            this._rev = rev;
            this._rebuild(layer, query);
        }
        this._paintHeader(layer);
        this._paintBadges(layer);
        this._paintStrip(layer);
        this.list.refresh();
    }

    private _rebuild(layer: GLLayer, query: string) {
        this._listings.clear();
        if (query) {
            const found = layer.search(query, {limit: SEARCH_LIMIT});
            this.model.buildSearch(found.ids, found.more);
        } else {
            const layers = layer.layers.enabled ? layer.layers.ordered().map(l => ({id: l.id, collapsed: !!l.collapsed})) : null;
            this.model.build({
                layers,
                expandedGroups: this._expanded,
                listing: id => {
                    const listing = layer.listing(id === undefined ? {} : {layerId: id});
                    if (id !== undefined) this._listings.set(id, listing);
                    return listing;
                },
            });
        }
        this.list.setCount(this.model.rowCount);
    }

    // ------------------------------------------------------------ header, badges, selection strip

    private _paintHeader(layer: GLLayer) {
        const layers = layer.layers;
        const all = layers.enabled ? layers.ordered() : [];
        const anyOpen = all.some(l => !l.collapsed);
        const buttons: Node[] = [iconButton("ph-selection-all", this.t("board.selectAll"), () => { layer.selectAll(); })];
        if (layers.enabled) {
            buttons.push(iconButton("ph-stack-plus", this.t("board.createLayer"), () => { this.actions.newLayer(layer); }));
            if (all.length) {
                buttons.push(iconButton(anyOpen ? "ph-arrows-in-line-vertical" : "ph-arrows-out-line-vertical",
                    this.t(anyOpen ? "board.collapseAllLayers" : "board.expandAllLayers"),
                    () => { for (const l of all) layers.setCollapsed(l.id, anyOpen); }));
            }
        }
        buttons.push(
            iconButton("ph-arrows-clockwise", this.t("board.refresh"), () => this.refresh()),
            iconButton("ph-magnifying-glass", this.t("board.search"), () => this._toggleSearch(), this._searchOpen ? "btn-active" : ""));
        this._header.replaceChildren(
            span({class: "text-[10px] uppercase font-bold opacity-50"}, this.t("board.title"),
                span({class: "ml-1 opacity-70"}, String(layer.count))),
            div({class: "flex items-center"}, ...buttons));
    }

    private _toggleSearch() {
        this._searchOpen = !this._searchOpen;
        this._searchPanel.classList.toggle("hidden", !this._searchOpen);
        if (this._searchOpen) this._searchInput.focus();
        this._update();
    }

    private _paintBadges(layer: GLLayer) {
        const gl = this.host.gl;
        // The user's page-wide filters: the ones this panel's badges can take off.
        const filters = gl.getFilters();
        if (!filters.length) {
            this._badges.replaceChildren(span({class: "text-xs opacity-50"}, this.t("filters.empty")));
            return;
        }
        this._badges.replaceChildren(...filters.map(f => span({class: "badge badge-sm gap-1"},
            gl.describeFilter(f, layer),
            button({type: "button", class: "opacity-60 hover:opacity-100", title: this.t("filters.remove"), "aria-label": this.t("filters.remove"),
                onclick: () => gl.removeFilter(f.id)}, "×"))));
    }

    private _paintStrip(layer: GLLayer) {
        const n = layer.selectedCount, picked = layer.layers.selected();
        const show = n >= 2 || picked.length > 0;
        this._strip.classList.toggle("hidden", !show);
        if (!show) return;
        const editing = this.host.gl.editingEnabled;
        const nodes: Node[] = [span({class: "flex-1 font-medium"}, this.t("board.selectedCount", {count: n + picked.length}))];
        if (editing && n && layer.layers.enabled) {
            nodes.push(iconButton("ph-stack", this.t("board.moveSelectionToLayer"), e => this._menu(e,
                this.actions.layerChoices(layer, undefined, id => this.actions.moveToLayer(layer, layer.selectedIds(), id)))));
        }
        nodes.push(iconButton("ph-selection-slash", this.t("board.deselect"), () => { layer.selectIds([]); layer.layers.select([]); }));
        if (editing) nodes.push(iconButton("ph-trash", this.t("board.deleteSelection"), () => this._deleteSelection(layer), "text-error"));
        this._strip.replaceChildren(...nodes);
    }

    private async _deleteSelection(layer: GLLayer) {
        if (layer.selectedCount) layer.removeSelection();
        for (const id of layer.layers.selected()) await this._deleteLayer(layer, id);
    }

    private _menu(e: MouseEvent, items: MenuItem[]) {
        e.preventDefault();
        if (items.length) (globalThis as any).ContextMenu.open(e, items);
    }

    // ------------------------------------------------------------ rows

    private _renderRow(index: number): HTMLElement | null {
        const layer = this.layer;
        const row = this.model.rowAt(index);
        if (!layer || !row) return null;
        switch (row.kind) {
            case "layer": return this._layerRow(layer, row);
            case "group": return this._groupRow(layer, row);
            case "annotation": return this._annotationRow(layer, row, index);
            case "more": return div({"data-row": "more", class: "flex items-center px-3 text-xs opacity-60"}, this.t("board.moreMatches"));
        }
    }

    private _hoverActions(...nodes: (Node | null)[]): HTMLElement {
        return div({class: "flex items-center shrink-0 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity"}, ...nodes.filter(Boolean));
    }

    private _layerRow(layer: GLLayer, row: Extract<Row, {kind: "layer"}>): HTMLElement {
        const layers = layer.layers;
        const l = layers.byId(row.layerId);
        if (!l) return div({"data-row": "layer"});
        const active = layers.activeId === l.id;
        const editing = this.host.gl.editingEnabled;
        const name = this._renaming === l.id ? this._renameInput(layer, l.id, l.name) : span({class: "truncate font-semibold text-xs"}, l.name || this.t("board.layerName", {name: l.id}));
        const area = this._areaOf(layer, l.id, row.count);
        return div({
                "data-row": "layer",
                class: `group flex items-center gap-1 px-1 cursor-pointer border-b border-base-300 ${layers.isSelected(l.id) ? "bg-primary/20" : "bg-base-200"} ${active ? "border-r-4 border-r-primary" : ""}`,
                title: this.t(active ? "board.activeLayerHint" : "board.activateLayerHint"),
                onclick: (e: MouseEvent) => {
                    if (this._renaming) return;
                    // Ctrl picks whole layers for a bulk action; a plain click chooses where new annotations go.
                    if (e.ctrlKey || e.metaKey) layers.select([l.id], "toggle");
                    else if (active) layers.unsetActive();
                    else layers.setActive(l.id);
                },
                oncontextmenu: (e: MouseEvent) => this._menu(e, this._layerActions(layer, l.id, row.count)),
            },
            iconButton(l.collapsed ? "ph-caret-right" : "ph-caret-down", this.t(l.collapsed ? "board.expandLayer" : "board.collapseLayer"),
                () => layers.setCollapsed(l.id, !l.collapsed)),
            name,
            span({class: "badge badge-ghost badge-xs shrink-0"}, String(row.count)),
            area ? span({class: "text-[10px] opacity-60 shrink-0", title: this.t("board.area")}, `Σ ${area}`) : null,
            active ? icon("ph-pencil-simple-line", "text-xs text-primary shrink-0") : null,
            span({class: "flex-1"}),
            this._hoverActions(
                iconButton(l.visible ? "ph-eye" : "ph-eye-slash", this.t("board.layerVisibility"), () => layers.setVisible(l.id, !l.visible)),
                iconButton("ph-caret-up", this.t("board.moveLayerUp"), () => layers.move(l.id, 1)),
                iconButton("ph-caret-down", this.t("board.moveLayerDown"), () => layers.move(l.id, -1)),
                editing ? iconButton("ph-dots-three", this.t("board.layerActions"), e => this._menu(e, this._layerActions(layer, l.id, row.count))) : null));
    }

    private _renameInput(layer: GLLayer, layerId: string, name: string): HTMLInputElement {
        let done = false;
        const finish = (commit: boolean, value: string) => {
            if (done) return;
            done = true;
            this._renaming = null;
            const next = value.trim();
            if (commit && next && next !== name) layer.layers.rename(layerId, next);
            else this._update();
        };
        const node: HTMLInputElement = input({
            class: "input input-xs input-bordered flex-1 min-w-0", value: name, "aria-label": this.t("board.renameLayer"),
            onclick: (e: Event) => e.stopPropagation(),
            onkeydown: (e: KeyboardEvent) => {
                if (e.key === "Enter") { e.preventDefault(); finish(true, node.value); }
                else if (e.key === "Escape") { e.stopPropagation(); finish(false, node.value); }
            },
            onblur: () => finish(true, node.value),
        });
        queueMicrotask(() => { node.focus(); node.select(); });
        return node;
    }

    private _layerActions(layer: GLLayer, layerId: string, count: number): MenuItem[] {
        const selected = layer.selectedIds();
        const movable = selected.length > BULK_LIMIT ? selected : selected.filter(id => layer.rowOf(id)?.layerId !== layerId);
        const editing = this.host.gl.editingEnabled;
        const items: MenuItem[] = [{title: this.t("board.selectAllInLayer"), icon: "ph-selection-all", action: () => { layer.selectAll({layerId}); }}];
        if (editing) {
            items.push(
                {title: this.t("board.moveSelectionHere", {count: movable.length}), icon: "ph-arrow-bend-down-right", disabled: !movable.length,
                    containerCss: movable.length ? "" : "opacity-40 pointer-events-none", action: () => this.actions.moveToLayer(layer, movable, layerId)},
                {title: this.t("board.renameLayer"), icon: "ph-pencil-simple", action: () => { this._renaming = layerId; this._update(); }},
                {title: this.t("board.deleteLayer"), icon: "ph-trash", action: () => { this._deleteLayer(layer, layerId, count); }});
        }
        return items;
    }

    private async _deleteLayer(layer: GLLayer, layerId: string, count = layer.stats().byLayer.get(layerId) ?? 0) {
        const l = layer.layers.byId(layerId);
        if (!l) return;
        if (count > 0) {
            const ok = await UI.Modal.confirm({
                header: this.t("board.deleteLayer"),
                body: this.t("board.deleteLayerConfirm", {name: l.name, count}),
                confirmLabel: this.t("board.deleteLayer"),
            });
            if (!ok) return;
        }
        await layer.removeLayer(layerId, {source: "user"});
    }

    private _groupRow(layer: GLLayer, row: Extract<Row, {kind: "group"}>): HTMLElement {
        const preset = this.host.gl.presets.all().find(p => p.index === row.presetIndex);
        const members = () => Array.from(this.model.groupMembers(row.key));
        const small = row.count <= BULK_LIMIT && this.host.gl.editingEnabled;
        const node: HTMLElement = div({
                "data-row": "group", class: "group flex items-center gap-1 pl-4 pr-1 text-xs hover:bg-base-200 cursor-pointer",
                title: this.t("board.groupHint"),
                onclick: () => {
                    if (this._expanded.has(row.key)) this._expanded.delete(row.key); else this._expanded.add(row.key);
                    this._update();
                },
                oncontextmenu: (e: MouseEvent) => this._menu(e, this._groupActions(layer, row, members)),
            },
            icon(row.expanded ? "ph-caret-down" : "ph-caret-right", "text-[10px] opacity-60"),
            icon("ph-tag", "text-sm shrink-0"),
            span({class: "truncate font-medium"}, this.presets.nameOf(preset)),
            span({class: "opacity-60 shrink-0"}, this.t("board.groupCount", {count: row.count})),
            span({class: "flex-1"}),
            small ? this._hoverActions(
                iconButton("ph-caret-up", this.t("board.moveUp"), () => { layer.moveOrder(members(), "up"); }),
                iconButton("ph-caret-down", this.t("board.moveDown"), () => { layer.moveOrder(members(), "down"); }),
                layer.layers.enabled ? iconButton("ph-stack", this.t("board.moveSelectionToLayer"), e => this._menu(e,
                    this.actions.layerChoices(layer, row.layerId, id => this.actions.moveToLayer(layer, members(), id)))) : null) : null);
        // A user-supplied colour goes through the DOM, never through markup.
        (node.children[1] as HTMLElement).style.color = preset?.color ?? "";
        return node;
    }

    private _groupActions(layer: GLLayer, row: Extract<Row, {kind: "group"}>, members: () => number[]): MenuItem[] {
        const items: MenuItem[] = [{title: this.t("board.selectGroup"), icon: "ph-selection-all", action: () => layer.selectIds(members())}];
        if (this.host.gl.editingEnabled && layer.layers.enabled) {
            items.push({title: this.t("board.moveSelectionToLayer"), icon: "ph-stack",
                children: this.actions.layerChoices(layer, row.layerId, id => this.actions.moveToLayer(layer, members(), id))});
        }
        return items;
    }

    private _annotationRow(layer: GLLayer, row: Extract<Row, {kind: "annotation"}>, index: number): HTMLElement {
        const gl = this.host.gl;
        const info = layer.rowOf(row.id);
        if (!info) return div({"data-row": "annotation"});
        const preset = gl.presets.byId(info.presetId);
        const kind = gl.kind(info.type);
        const label = layer.labelOf(row.id);
        const lock = layer.lockStateOf(row.id);
        const time = info.created ? new Date(info.created) : null;
        const kindIcon: HTMLElement = icon(kind?.icon ?? gl.tools.get(kind?.id ?? "")?.icon ?? "ph-shapes", "text-sm shrink-0");
        kindIcon.style.color = preset?.color ?? "";
        const editing = gl.editingEnabled && !info.hidden;
        const node: HTMLElement = div({
                "data-row": "annotation", "data-id": String(row.id),
                class: `group flex items-center gap-1 pr-1 text-xs border-l-4 ${info.selected ? "bg-primary/20" : "hover:bg-base-200"} ${info.hidden ? "opacity-45 line-through" : "cursor-pointer"}`,
                "aria-disabled": info.hidden ? "true" : undefined,
                "aria-selected": info.selected ? "true" : "false",
                onclick: (e: MouseEvent) => this._pick(layer, row.id, index, e),
                onmouseenter: () => layer.highlight(row.id),
                onmouseleave: () => layer.highlight(null),
                oncontextmenu: (e: MouseEvent) => {
                    e.preventDefault();
                    if (info.hidden) return;
                    (globalThis as any).CanvasContextMenu.open({event: e, viewer: this.viewer, active: row.id, selection: [row.id], source: "board"});
                },
            },
            kindIcon,
            span({class: "truncate font-medium"}, this.presets.nameOf(preset) === this.t("presets.unnamed") && kind ? gl.kindTitle(kind.id) : this.presets.nameOf(preset)),
            info.label !== undefined && info.label !== "" ? span({class: "opacity-60 shrink-0"}, String(info.label)) : null,
            span({class: "flex-1"}),
            info.comments ? span({class: "flex items-center gap-0.5 opacity-60 shrink-0"}, icon("ph-chat-teardrop-dots", "text-xs"), String(info.comments)) : null,
            lock?.locked ? span({class: "badge badge-xs badge-warning shrink-0", title: lock.reason ?? ""}, this.t("lock.badge")) : null,
            info.hidden ? span({class: "badge badge-xs badge-ghost shrink-0 no-underline"}, this.t("board.filtered")) : null,
            label.text ? span({class: "flex items-center gap-0.5 opacity-70 shrink-0"}, icon(LABEL_ICON[label.source] ?? "ph-tag", "text-xs"), label.text) : null,
            time && !Number.isNaN(time.getTime()) ? span({class: "opacity-50 shrink-0 tabular-nums", title: time.toLocaleString()},
                time.toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"})) : null,
            editing ? this._hoverActions(
                iconButton("ph-caret-up", this.t("board.moveUp"), () => { layer.moveOrder([row.id], "up"); }),
                iconButton("ph-caret-down", this.t("board.moveDown"), () => { layer.moveOrder([row.id], "down"); }),
                iconButton("ph-dots-three", this.t("board.annotationActions"), e =>
                    (globalThis as any).CanvasContextMenu.open({event: e, viewer: this.viewer, active: row.id, selection: [row.id], source: "board"}))) : null);
        node.style.paddingLeft = `${4 + row.depth * 12}px`;
        node.style.borderLeftColor = preset?.color ?? "transparent";
        return node;
    }

    private _pick(layer: GLLayer, id: number, index: number, e: MouseEvent) {
        const info = layer.rowOf(id);
        if (!info || info.hidden) return;
        if (e.shiftKey && this._anchor !== null && layer.rowOf(this._anchor)) {
            const from = this.model.indexOf(this._anchor);
            let ids = from < 0 ? [id] : this.model.idsBetween(from, index);
            // Hidden annotations are not picked up by a range (checked only when something is hidden at all).
            ids = ids.filter(x => !layer.rowOf(x)?.hidden);
            layer.selectIds(ids);
        } else if (e.ctrlKey || e.metaKey) {
            layer.selectIds([id], "toggle");
            this._anchor = id;
        } else {
            layer.selectIds([id]);
            layer.focus(id, {zoom: this.options.focusWithZoom, padding: 2});
            this._anchor = id;
        }
        this.options.onPick(id, e);
    }

    // ------------------------------------------------------------ layer area (lazy, in idle slices)

    /**
     * Summed area of a layer's annotations. Never computed while painting: the
     * row shows the cached figure, and a miss starts a job that adds up a few
     * thousand annotations per slice and repaints when it is done. A change of
     * the data drops the figure, so it is only ever computed for layers in view.
     */
    private _areaOf(layer: GLLayer, layerId: string, count: number): string | null {
        if (!count) return null;
        const rev = layer.dataRevision;
        const hit = this._areas.get(layerId);
        if (hit?.rev === rev) return hit.text;
        this._areas.set(layerId, {rev, text: null});
        const ids = this._listings.get(layerId)?.ids;
        if (!ids?.length) return null;
        let i = 0, sum = 0;
        const step = () => {
            this._areaJob = 0;
            if (this._destroyed || layer.dataRevision !== rev) return;
            const until = performance.now() + 6;
            while (i < ids.length && performance.now() < until) {
                for (const end = Math.min(ids.length, i + 256); i < end; i++) sum += layer.metrics(ids[i])?.areaPx ?? 0;
            }
            if (i < ids.length) { this._areaJob = setTimeout(step, 16) as unknown as number; return; }
            const scalebar = this.viewer?.scalebar;
            const text = sum > 0 ? (typeof scalebar?.imageAreaToGivenUnits === "function"
                ? String(scalebar.imageAreaToGivenUnits(sum)) : `${Math.round(sum)} px²`) : "";
            this._areas.set(layerId, {rev, text: text || null});
            // Also when there is nothing to show: the repaint is what starts the next layer's job.
            this._update();
        };
        // One job at a time; the next repaint starts the next layer's.
        if (!this._areaJob) this._areaJob = setTimeout(step, 50) as unknown as number;
        else this._areas.delete(layerId);
        return null;
    }
}
