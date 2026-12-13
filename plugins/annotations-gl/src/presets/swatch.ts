import {icon, tags} from "../env";
import type {Button, Host} from "../env";
import type {PresetController} from "./controller";
import {PresetBindList} from "./bind-list";

const {div, span, button, i} = tags;

/** The shared class picker, wherever it is shown. */
export function buildBindList(host: Host, presets: PresetController, options: {maxHeight?: string; empty?: Node} = {}): HTMLElement {
    return new PresetBindList({
        rows: presets.rows(),
        leftId: presets.boundId("primary"),
        rightId: presets.boundId("secondary"),
        disabled: !presets.enabled,
        maxHeight: options.maxHeight,
        empty: options.empty,
        scope: presets.scope,
        t: key => host.t(key),
        onBind: (id: string, side: Button, explicit: boolean) => { presets.bind(id, side, {toggle: explicit}); },
        onSelectGroup: groupId => presets.selectGroup(groupId),
    }).create();
}

/**
 * The toolbar's class button: two mouse glyphs tinted with the classes bound
 * to the left and right button. It opens the class picker.
 */
export class PresetSwatch {
    readonly button: any;
    private readonly _left: HTMLElement;
    private readonly _right: HTMLElement;
    private readonly _panel: HTMLElement;

    constructor(private readonly host: Host, private readonly presets: PresetController, private readonly openEditor: () => void) {
        // Colours are applied through the DOM, so a user-supplied colour never reaches markup.
        this._left = i({class: "ph-light ph-mouse-left-click text-sm"});
        this._right = i({class: "ph-light ph-mouse-right-click text-sm"});
        this._panel = div({class: "flex flex-col w-56 bg-base-200"});
        this.button = new UI.ToolbarPanelButton({
            id: `${host.id}-preset-swatch`,
            itemID: `${host.id}-preset-swatch`,
            icon: span({class: "inline-flex items-center gap-0.5"}, this._left, this._right),
            label: host.t("toolbar.presetSwatch"),
            onOpen: () => this._renderPanel(),
        }, this._panel);
        host.onDispose(presets.on(() => this.refresh()));
        this.refresh();
    }

    refresh() {
        const paint = (el: HTMLElement, side: Button) => {
            const id = this.presets.boundId(side);
            const color = id ? this.host.gl.presets.byId(id)?.color : undefined;
            el.style.color = color || "";
            el.style.opacity = color ? "1" : "0.5";
        };
        paint(this._left, "primary");
        paint(this._right, "secondary");
        if (this.button.isOpen?.()) this._renderPanel();
    }

    private _renderPanel() {
        const {host} = this;
        this._panel.replaceChildren(
            div({class: "flex items-center justify-between px-1 pb-1.5"},
                span({class: "text-[11px] font-semibold uppercase tracking-wide opacity-50"}, host.t("toolbar.presetSwatchTitle"))),
            buildBindList(host, this.presets, {
                maxHeight: "240px",
                empty: div({class: "text-xs opacity-50 text-center py-3"}, host.t("toolbar.noPresets")),
            }),
            button({
                type: "button",
                class: "btn btn-ghost btn-xs justify-center gap-1 normal-case font-normal opacity-70 hover:opacity-100 mt-1 pt-1 border-t border-base-300 rounded-none",
                onclick: () => { this.button.close?.(); this.openEditor(); },
            }, icon("ph-pencil-simple", "text-xs"), host.t("toolbar.editPresets")),
        );
    }
}
