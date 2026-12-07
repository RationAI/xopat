import {icon, tags, toast} from "../env";
import type {Host, Preset} from "../env";
import type {PresetController} from "./controller";
import {PresetCard} from "./card";

const {div, span, input, button, h4} = tags;

/** Event a listener may use to add entries to the class editor or replace some. */
export const RENDER_EVENT = "render-annotation-presets";

/**
 * The class editor: one dialog, whatever opened it. Classes are edited here
 * and each card carries the same left/right bind buttons as the pickers.
 */
export class PresetEditor {
    private _modal: any = null;
    private _cards = new Map<string, PresetCard>();
    private _list: HTMLElement | null = null;
    private _empty: HTMLElement | null = null;
    private _noResults: HTMLElement | null = null;
    private _addHost: HTMLElement | null = null;
    private _picker: any = null;
    private _expanded: string | undefined;
    private _filter = "";
    private _offController: (() => void) | null = null;
    private _ids = "";

    constructor(private readonly host: Host, private readonly presets: PresetController,
                private readonly raise: (name: string, payload: Record<string, unknown>) => void) {}

    get isOpen(): boolean { return this._modal !== null; }

    open() {
        const {host, presets} = this;
        if (!presets.enabled) {
            toast(host.t("errors.annotationsDisabled"), "warn", 2500);
            return;
        }
        this.close();
        this._expanded = undefined;
        this._filter = "";
        this._list = div({class: "flex flex-col gap-1 max-h-[60vh] overflow-y-auto pr-1"});
        this._empty = div({class: "flex flex-col items-center justify-center gap-2 py-6 text-center text-base-content/60 hidden"},
            icon("ph-tag", "text-2xl opacity-60"), span({class: "text-sm"}, host.t("presets.emptyState")));
        this._noResults = div({class: "flex flex-col items-center justify-center gap-1 py-4 text-center text-base-content/60 hidden"},
            span({class: "text-sm"}, host.t("presets.noFilterResults")));
        this._renderList();

        const modal = new UI.Modal({
            header: this._header(),
            body: div({class: "flex flex-col gap-2"}, this._empty, this._list, this._noResults),
            footer: div({class: "flex justify-end items-center gap-2 w-full pt-3 mt-1 border-t border-base-300"},
                button({type: "button", class: "btn btn-primary btn-sm px-6", onclick: () => this.close()}, host.t("presets.finishEditing"))),
            width: "min(36rem, 92vw)",
            allowResize: true,
            allowClose: true,
            isBlocking: true,
        });
        modal.create().classList.add("preset-modify-dialog");
        document.body.appendChild(modal.root);
        modal.open();
        this._modal = modal;
        this._offController = presets.on(() => this._sync());
    }

    close() {
        this._offController?.();
        this._offController = null;
        this._picker?.remove?.();
        this._picker = null;
        const modal = this._modal;
        this._modal = null;
        this._cards.clear();
        this._list = this._empty = this._noResults = this._addHost = null;
        if (!modal) return;
        modal.close?.();
        modal.root?.remove?.();
    }

    /** Classes came or went: rebuild. Anything else (a binding, a field): repaint in place, so typing is never interrupted. */
    private _sync() {
        if (!this._list) return;
        const ids = this.presets.all().map(p => p.presetID).join("\n");
        if (ids !== this._ids) {
            this._renderList();
            this._refreshAdd();
            return;
        }
        const left = this.presets.boundId("primary"), right = this.presets.boundId("secondary");
        for (const [id, card] of this._cards) card.setBound(id === left, id === right);
    }

    private _renderList() {
        const list = this._list;
        if (!list) return;
        const {host, presets} = this;
        const all = presets.all();
        this._ids = all.map(p => p.presetID).join("\n");
        this._cards.clear();
        // Listeners may put their own entries next to the classes or in place of some.
        const event: {presets: unknown[]} = {presets: [...all]};
        this.raise(RENDER_EVENT, event);
        const nodes: Node[] = [];
        for (const item of Array.isArray(event.presets) ? event.presets : all) {
            if (item && typeof item === "object" && typeof (item as Preset).presetID === "string" && presets.all().includes(item as Preset)) {
                nodes.push(this._card(item as Preset));
            } else if (typeof item === "string" || item instanceof Node || typeof (item as any)?.create === "function") {
                // Foreign content goes through the sanitizer.
                const node = UI.BaseComponent.toNode(item);
                if (node) nodes.push(node);
            }
        }
        list.replaceChildren(...nodes);
        this._empty?.classList.toggle("hidden", this._cards.size > 0);
        this._applyFilter(this._filter);
        if (!host.presetModify) this._expanded = undefined;
    }

    private _card(p: Preset): HTMLElement {
        const {host, presets} = this;
        const card = new PresetCard({
            preset: {...p, meta: {...p.meta}},
            expanded: this._expanded === p.presetID,
            enableModify: host.presetModify,
            bound: {left: presets.boundId("primary") === p.presetID, right: presets.boundId("secondary") === p.presetID},
            lock: presets.lockOf(p),
            t: key => host.t(key),
            callbacks: {
                onSelect: id => {
                    // One card open at a time; a click on the open one folds it.
                    this._expanded = this._expanded === id ? undefined : id;
                    for (const [cid, c] of this._cards) c.setExpanded(cid === this._expanded);
                },
                onBind: (id, side) => { presets.bind(id, side, {toggle: true}); },
                onField: (id, field, value) => { presets.updateField(id, field, value); },
                onMetaAdd: (id, name) => presets.addMeta(id, name),
                onMetaDelete: (id, key) => presets.removeMeta(id, key),
                onRoi: (id, on) => presets.setRoi(id, on),
                onDelete: id => { presets.remove(id); },
            },
        });
        this._cards.set(p.presetID, card);
        return card.create();
    }

    private _applyFilter(value: string) {
        this._filter = value;
        const search = value.trim().toLowerCase();
        let visible = 0;
        for (const [id, card] of this._cards) {
            const meta = this.host.gl.presets.byId(id)?.meta ?? {};
            const name = String(meta.category?.value ?? "").toLowerCase();
            const collection = String(meta.collection?.name ?? "").toLowerCase();
            const show = !search || name.includes(search) || collection.includes(search)
                || (!name && this.host.t("presets.unnamed").toLowerCase().includes(search));
            card.root?.classList.toggle("hidden", !show);
            if (show) visible++;
        }
        this._noResults?.classList.toggle("hidden", visible > 0 || this._cards.size === 0);
    }

    private _header(): HTMLElement {
        const {host} = this;
        this._addHost = div({class: "flex items-center shrink-0"});
        this._refreshAdd();
        return div({class: "flex flex-col sm:flex-row items-start sm:items-center justify-between w-full gap-3 pb-2"},
            div({class: "flex items-center gap-2"}, icon("ph-tag", "text-primary"),
                h4({class: "text-lg font-bold"}, host.t("presets.dialogTitle"))),
            div({class: "flex items-center gap-2 w-full sm:w-auto"},
                div({class: "relative flex-1 sm:w-64"},
                    span({class: "absolute inset-y-0 left-0 flex items-center pl-3 opacity-50"}, icon("ph-magnifying-glass", "text-xs")),
                    input({
                        class: "input input-bordered input-sm w-full pl-9 focus:input-primary",
                        type: "text",
                        placeholder: host.t("presets.filterPlaceholder"),
                        "aria-label": host.t("presets.filterPlaceholder"),
                        oninput: (e: any) => this._applyFilter(e.target.value),
                    })),
                this._addHost));
    }

    /**
     * How a class is added. With a closed vocabulary the user picks from what
     * the connected service accepts: a class it does not know would be stored
     * with the annotation and lost on the way upstream.
     */
    private _refreshAdd() {
        const slot = this._addHost;
        if (!slot) return;
        // An Autocomplete portals its panel to the body; `remove()` detaches it.
        this._picker?.remove?.();
        this._picker = null;
        const {host, presets} = this;
        if (!host.presetModify) { slot.replaceChildren(); return; }
        if (!presets.vocabularyLocked) {
            slot.replaceChildren(button({
                type: "button", class: "btn btn-primary btn-sm gap-1 shrink-0", title: host.t("presets.addNew"),
                onclick: () => {
                    // Creating a class already rebuilt the list (the controller told us).
                    const p = presets.create();
                    if (!p) return;
                    this._expanded = p.presetID;
                    for (const [cid, c] of this._cards) c.setExpanded(cid === this._expanded);
                    this._cards.get(p.presetID)?.root?.scrollIntoView?.({block: "nearest"});
                },
            }, icon("ph-plus", "text-xs"), span(host.t("presets.addNew"))));
            return;
        }
        const available = host.gl.unusedVocabularyEntries();
        if (!available.length) {
            slot.replaceChildren(span({class: "text-xs opacity-60 shrink-0", title: host.t("presets.vocabularyLocked")},
                host.t("presets.vocabularyExhausted")));
            return;
        }
        this._picker = new UI.Autocomplete({
            size: "sm",
            allowClear: false,
            placeholder: host.t("presets.vocabularyPick"),
            options: available.map(e => ({value: e.value, label: e.label ?? e.value, description: (e as any).description})),
            onChange: (value: string) => {
                if (!value) return;
                presets.addFromVocabulary(value);
                this._sync();
            },
        });
        slot.replaceChildren(div({class: "shrink-0 w-56"}, this._picker.create()));
    }
}
