import {icon, tags} from "../env";
import type {Button, Preset} from "../env";
import {bindButton, paintBindButton} from "./bind-list";

const {div, span, input, button} = tags;

const ROW_BASE = "rounded-md border border-base-300/70 bg-base-100 hover:border-primary/50 transition-all";
const ROW_SELECTED = "rounded-md border border-primary bg-base-100 ring-1 ring-primary/30";

export interface CardCallbacks {
    onSelect(id: string): void;
    onBind(id: string, side: Button): void;
    /** `color`, `category` (the name) or a meta key. */
    onField(id: string, field: string, value: string): void;
    /** Returns the key of the new field, or null. */
    onMetaAdd(id: string, name: string): string | null;
    onMetaDelete(id: string, key: string): boolean;
    /** Make the class a region-of-interest class (its annotations are ROIs). */
    onRoi(id: string, on: boolean): boolean;
    onDelete(id: string): void;
}

export interface CardOptions {
    preset: Preset;
    expanded: boolean;
    enableModify: boolean;
    bound: {left: boolean; right: boolean};
    /** Fields the connected service owns: read-only, never deletable. */
    lock: {title: boolean; metaKeys: Set<string>; reason: string};
    t(key: string): string;
    callbacks: CardCallbacks;
}

/**
 * One annotation class as a collapsible row. Collapsed it is a single line
 * (colour, name, bindings, delete); expanded it shows the class's extra fields.
 * The drawing shape is not a class property — it is the toolbar's tool.
 *
 * View only: every change is reported through `callbacks`.
 */
export class PresetCard extends (UI.BaseComponent as any) {
    private readonly o: CardOptions;
    private _expanded: boolean;
    private _editor?: HTMLElement;
    private _chevron?: HTMLElement;
    private _metaList?: HTMLElement;
    private _badge?: HTMLElement;
    private _bindLeft?: HTMLElement;
    private _bindRight?: HTMLElement;
    root?: HTMLElement;

    constructor(options: CardOptions) {
        super({extraClasses: {}});
        this.o = options;
        this._expanded = options.expanded;
        (this as any).classMap = {base: options.expanded ? ROW_SELECTED : ROW_BASE};
    }

    /** Not `id`: BaseComponent owns that field (the DOM id) and assigns it. */
    get presetId(): string { return this.o.preset.presetID; }

    setExpanded(on: boolean) {
        this._expanded = on;
        if (this.root) this.root.className = on ? ROW_SELECTED : ROW_BASE;
        this._editor?.classList.toggle("hidden", !on);
        this._chevron?.classList.toggle("rotate-90", on);
    }

    /** Reflect a binding change made elsewhere (toolbar, shortcut, side panel). */
    setBound(left: boolean, right: boolean) {
        if (this._bindLeft) paintBindButton(this._bindLeft, "primary", left);
        if (this._bindRight) paintBindButton(this._bindRight, "secondary", right);
    }

    create(): HTMLElement {
        if (this.root) return this.root;
        const row: HTMLElement = div({...(this as any).commonProperties, "data-preset-id": this.presetId});
        row.append(this._head(), this._body());
        this.root = row;
        return row;
    }

    private _metaKeys(): string[] {
        // `role` is the ROI switch below, not a free-text field.
        return Object.keys(this.o.preset.meta).filter(k => k !== "category" && k !== "role");
    }

    private _head(): HTMLElement {
        const {preset, t, callbacks: cb, enableModify, lock} = this.o;
        const stop = (e: Event) => e.stopPropagation();

        const colorChip = input({
            class: "border border-base-300 bg-transparent cursor-pointer rounded overflow-hidden shrink-0",
            // A native colour input ignores width/height utilities the shipped
            // stylesheet may not carry and falls back to its ~44px default.
            style: "width:1.15rem;height:1.15rem;padding:0",
            type: "color",
            value: preset.color,
            disabled: !enableModify,
            title: t("presets.color"),
            "aria-label": t("presets.color"),
            onclick: stop,
            onchange: (e: any) => cb.onField(preset.presetID, "color", e.target.value),
        });

        const name = preset.meta.category?.value;
        const title = enableModify && !lock.title
            ? input({
                class: "input input-xs bg-transparent border-none focus:bg-base-200 hover:bg-base-200/60 transition-colors flex-1 min-w-0 px-2 font-medium",
                placeholder: t("presets.unnamed"),
                "aria-label": t("presets.name"),
                value: name === undefined || name === null ? "" : String(name),
                onclick: stop,
                onchange: (e: any) => cb.onField(preset.presetID, "category", e.target.value),
            })
            : span({class: "text-sm font-medium px-2 truncate flex-1", title: lock.title ? lock.reason : undefined},
                name ? String(name) : t("presets.unnamed"));

        this._badge = span({class: "badge badge-ghost badge-xs shrink-0"});
        this._paintBadge();

        const deleteBtn = enableModify ? button({
            type: "button",
            class: "btn btn-ghost btn-xs btn-square text-error opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity shrink-0",
            title: t("presets.delete"),
            "aria-label": t("presets.delete"),
            onclick: (e: Event) => { e.stopPropagation(); cb.onDelete(preset.presetID); },
        }, icon("ph-trash", "text-[10px]")) : null;

        this._chevron = icon("ph-caret-right", `text-[10px] opacity-50 shrink-0 transition-transform ${this._expanded ? "rotate-90" : ""}`);

        // Same bind controls as the class pickers, so a class can be put on a
        // mouse button right where it is edited.
        this._bindLeft = bindButton({side: "primary", bound: this.o.bound.left, title: t("presets.leftClick"),
            onclick: () => cb.onBind(preset.presetID, "primary")});
        this._bindRight = bindButton({side: "secondary", bound: this.o.bound.right, title: t("presets.rightClick"),
            onclick: () => cb.onBind(preset.presetID, "secondary")});

        return div({class: "group flex items-center gap-2 px-2 py-0.5 cursor-pointer", onclick: () => cb.onSelect(preset.presetID)},
            this._chevron, colorChip, title, this._badge, this._bindLeft, this._bindRight, deleteBtn);
    }

    private _paintBadge() {
        if (!this._badge) return;
        const n = this._metaKeys().length;
        this._badge.textContent = n ? String(n) : "";
        this._badge.classList.toggle("hidden", n === 0);
    }

    private _body(): HTMLElement {
        const {t, enableModify} = this.o;
        this._metaList = div({class: "flex flex-col gap-1 flex-1"});
        const fields: HTMLElement = div({class: "flex items-start gap-2"},
            span({class: "text-xs opacity-60 shrink-0 w-12 pt-1"}, t("presets.fields")), this._metaList);
        const refresh = () => {
            this._metaList!.replaceChildren(...this._metaKeys().map(key => this._metaRow(key)));
            fields.classList.toggle("hidden", this._metaKeys().length === 0);
            this._paintBadge();
        };
        (this as any)._refreshMeta = refresh;
        refresh();
        this._editor = div({
            class: `flex flex-col gap-2 px-2 pb-2 pt-1 border-t border-base-200 ${this._expanded ? "" : "hidden"}`,
            onclick: (e: Event) => e.stopPropagation(),
        }, fields, this._roiRow(), enableModify ? this._addField() : null);
        return this._editor!;
    }

    private _roiRow(): HTMLElement {
        const {preset, t, enableModify, callbacks: cb} = this.o;
        return tags.label({class: "flex items-center gap-2 text-xs cursor-pointer", title: t("presets.roiHint")},
            input({type: "checkbox", class: "checkbox checkbox-xs", checked: preset.meta.role?.value === "roi",
                disabled: !enableModify,
                onchange: (e: any) => { if (!cb.onRoi(preset.presetID, !!e.target.checked)) e.target.checked = !e.target.checked; }}),
            span(t("presets.roi")));
    }

    private _metaRow(key: string): HTMLElement {
        const {preset, t, enableModify, lock, callbacks: cb} = this.o;
        const meta = preset.meta[key];
        const locked = lock.metaKeys.has(key);
        const wrap: HTMLElement = div({class: "relative group/meta flex-1"});
        wrap.append(input({
            class: "input input-bordered focus:input-primary transition-all input-xs w-full pr-7",
            placeholder: meta?.name || t("presets.valuePlaceholder"),
            "aria-label": meta?.name || key,
            type: "text",
            value: meta?.value === undefined || meta?.value === null ? "" : String(meta.value),
            disabled: !enableModify || locked,
            title: locked ? lock.reason : (meta?.name || undefined),
            onchange: (e: any) => cb.onField(preset.presetID, key, e.target.value),
        }));
        if (enableModify && !locked) {
            wrap.append(button({
                type: "button",
                class: "btn btn-ghost btn-xs btn-square absolute right-1 top-1/2 -translate-y-1/2 opacity-0 group-hover/meta:opacity-100 focus:opacity-100 text-error",
                title: t("presets.deleteField"),
                "aria-label": t("presets.deleteField"),
                onclick: () => {
                    if (!cb.onMetaDelete(preset.presetID, key)) return;
                    delete preset.meta[key];
                    (this as any)._refreshMeta();
                },
            }, icon("ph-trash", "text-[10px]")));
        }
        return wrap;
    }

    private _addField(): HTMLElement {
        const {preset, t, callbacks: cb} = this.o;
        const editor: HTMLElement = div({class: "join w-full hidden"});
        const close = () => {
            field.value = "";
            editor.classList.add("hidden");
            toggle.classList.remove("hidden");
        };
        const commit = () => {
            const name = field.value.trim();
            if (!name) return;
            const key = cb.onMetaAdd(preset.presetID, name);
            if (key) {
                preset.meta[key] = {name, value: ""};
                (this as any)._refreshMeta();
            }
            close();
        };
        const field: HTMLInputElement = input({
            class: "input input-xs input-bordered join-item flex-1",
            placeholder: t("presets.newFieldPlaceholder"),
            "aria-label": t("presets.newFieldPlaceholder"),
            onkeydown: (e: KeyboardEvent) => {
                if (e.key === "Enter") { e.preventDefault(); commit(); }
                else if (e.key === "Escape") { e.stopPropagation(); close(); }
            },
        });
        editor.append(field, button({type: "button", class: "btn btn-xs btn-primary join-item", onclick: commit}, t("presets.add")));
        const toggle: HTMLElement = button({
            type: "button",
            class: "btn btn-ghost btn-xs justify-start gap-1 normal-case opacity-60 hover:opacity-100 transition-opacity self-start ml-14",
            onclick: () => {
                editor.classList.remove("hidden");
                toggle.classList.add("hidden");
                field.focus();
            },
        }, icon("ph-plus", "text-[10px]"), t("presets.addField"));
        return div({class: "flex flex-col"}, toggle, editor);
    }
}
