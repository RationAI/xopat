import {tags} from "../env";
import type {Button} from "../env";
import type {PresetRow, PresetScope} from "./controller";

const {div, span, button, i} = tags;

export interface BindButtonOptions {
    side: Button;
    bound: boolean;
    title: string;
    disabled?: boolean;
    onclick(e: MouseEvent): void;
}

/**
 * The control that binds a class to one mouse button. One definition, so the
 * side panel, the toolbar picker and the class editor all show the same thing:
 * a mouse glyph, solid when that button paints with the class, faint otherwise.
 */
export function bindButton(o: BindButtonOptions): HTMLButtonElement {
    const node: HTMLButtonElement = button({
        type: "button",
        title: o.title,
        "aria-label": o.title,
        disabled: !!o.disabled,
        "data-bind-side": o.side === "primary" ? "left" : "right",
        onclick: (e: MouseEvent) => { e.stopPropagation(); o.onclick(e); },
    }, i({class: `ph-light ${o.side === "primary" ? "ph-mouse-left-click" : "ph-mouse-right-click"} text-sm`}));
    paintBindButton(node, o.side, o.bound);
    return node;
}

/** Restyle a button from {@link bindButton} after the binding changed. */
export function paintBindButton(node: HTMLElement, side: Button, bound: boolean) {
    const tone = side === "primary" ? "btn-primary" : "btn-secondary";
    node.className = `btn btn-xs btn-square shrink-0 ${bound ? tone : "btn-ghost opacity-30 hover:opacity-100"}`;
    node.setAttribute("aria-pressed", bound ? "true" : "false");
}

export interface BindListOptions {
    rows: PresetRow[];
    leftId: string | null;
    rightId: string | null;
    disabled?: boolean;
    /** CSS max-height of the scrolling list. */
    maxHeight?: string;
    /** Shown when there are no rows. */
    empty?: Node;
    /** Groups to switch between; the rows already put the other classes last. */
    scope?: PresetScope | null;
    t(key: string): string;
    /** `explicit` is true for the glyph buttons (may release), false for a row click. */
    onBind(id: string, side: Button, explicit: boolean): void;
    onSelectGroup?(groupId: string | null): void;
}

/** Value of the "all groups" entry of the switcher. */
const ALL_GROUPS = "*all";

/**
 * List of annotation classes with their mouse-button bindings — the one class
 * picker, used wherever a class is chosen for drawing.
 *
 * Clicking a row binds its class to the button it was clicked with (left click
 * → left button, right click → right button); the two glyph buttons do the same
 * explicitly, and are the only way to release a binding, so a stray click on an
 * already-active class never unbinds it.
 *
 * View only: it is handed rows and reports intent through `onBind`.
 */
export class PresetBindList extends (UI.BaseComponent as any) {
    private readonly o: BindListOptions;
    root?: HTMLElement;

    constructor(options: BindListOptions) {
        super({extraClasses: {}});
        this.o = options;
        (this as any).classMap = {base: "flex flex-col gap-0.5 overflow-y-auto"};
    }

    create(): HTMLElement {
        if (this.root) return this.root;
        const o = this.o;
        const root: HTMLElement = div({...(this as any).commonProperties});
        if (o.maxHeight) root.style.maxHeight = o.maxHeight;
        if (o.disabled) {
            root.style.opacity = "0.5";
            root.style.pointerEvents = "none";
            root.setAttribute("aria-disabled", "true");
        }
        if (o.scope?.groups.length) root.append(this._groupSwitch(o.scope));
        const main = o.rows.filter(row => !row.other);
        const other = o.rows.filter(row => row.other);
        if (!o.rows.length) {
            if (o.empty) root.append(o.empty);
        } else {
            for (const row of main) root.append(this._row(row));
            if (other.length) {
                root.append(div({class: "text-[10px] uppercase font-bold opacity-40 pt-1.5 px-1.5"}, o.t("presets.otherClasses")));
                for (const row of other) root.append(this._row(row));
            }
        }
        this.root = root;
        return root;
    }

    private _groupSwitch(scope: PresetScope): HTMLElement {
        const o = this.o;
        const host: HTMLElement = div({class: "pb-1"});
        new UI.Autocomplete({
            options: [
                ...scope.groups.map(g => ({value: g.id, label: g.name || g.id})),
                {value: ALL_GROUPS, label: o.t("presets.allGroups")},
            ],
            value: scope.selected ?? ALL_GROUPS,
            size: "xs",
            allowClear: false,
            placeholder: o.t("presets.group"),
            onChange: (value: string | null) => {
                if (value) o.onSelectGroup?.(value === ALL_GROUPS ? null : value);
            },
        }).attachTo(host);
        return host;
    }

    private _row(row: PresetRow): HTMLElement {
        const o = this.o;
        const isLeft = row.id === o.leftId, isRight = row.id === o.rightId;
        const bind = (side: Button, explicit: boolean) => { if (!o.disabled) o.onBind(row.id, side, explicit); };

        // Set through the DOM so a user-supplied colour never lands in markup.
        const tag: HTMLElement = i({class: "ph-light ph-tag text-base shrink-0"});
        tag.style.color = row.color || "";

        if (row.other) tag.className = "ph-light ph-tag text-xs shrink-0";
        return div({
                class: `flex items-center gap-2 pl-1.5 pr-1 ${row.other ? "py-0" : "py-0.5"} rounded-lg transition-colors cursor-pointer ${(isLeft || isRight) ? "bg-base-300" : "hover:bg-base-300/50"} ${row.dimmed || row.other ? "opacity-60" : ""}`.trim(),
                "data-preset-id": row.id,
                title: row.name,
                onclick: () => bind("primary", false),
                oncontextmenu: (e: MouseEvent) => { e.preventDefault(); bind("secondary", false); },
            },
            tag,
            span({class: `truncate flex-1 min-w-0 ${row.other ? "text-[11px]" : "text-xs font-medium"}`}, row.name),
            row.slotKey ? span({class: "kbd kbd-xs opacity-60 shrink-0"}, row.slotKey) : null,
            bindButton({side: "primary", bound: isLeft, disabled: o.disabled, title: o.t("presets.leftClick"), onclick: () => bind("primary", true)}),
            bindButton({side: "secondary", bound: isRight, disabled: o.disabled, title: o.t("presets.rightClick"), onclick: () => bind("secondary", true)}),
        );
    }
}
