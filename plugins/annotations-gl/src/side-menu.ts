import {iconButton, tags} from "./env";
import type {Host} from "./env";
import type {PresetController} from "./presets/controller";
import {buildBindList} from "./presets/swatch";

const {div, span, h3, a} = tags;

/** What the side menu shows below the classes (the annotation list). */
export interface ViewerPanel {
    create(): Node;
    /** The tab is back on screen or the data may have changed while it was not. */
    refresh(): void;
    destroy(): void;
}

interface ViewerUI {
    viewer: any;
    toggle: HTMLButtonElement;
    classes: HTMLElement;
    classList: HTMLElement;
    panelHost: HTMLElement;
    panel: ViewerPanel | null;
    section: {node: HTMLElement; destroy(): void} | null;
}

export interface SideMenuOptions {
    openEditor(): void;
    openSettings(): void;
    /** Builds the per-viewer panel under the classes; null for none. */
    panel?(viewer: any): ViewerPanel | null;
    /** A section between the classes and the panel (regions of interest); null for none. */
    section?(viewer: any): {node: HTMLElement; destroy(): void} | null;
}

/**
 * The per-viewer "Annotations" tab of the right side menu: the layer's on/off
 * switch, the class picker and the annotation list. One instance serves every
 * viewport; state is keyed by the viewport's slot id (`viewer.id`), which is
 * unique even when two viewports show the same slide.
 */
export class SideMenu {
    private readonly _ui = new Map<string, ViewerUI>();

    constructor(private readonly host: Host, private readonly presets: PresetController, private readonly options: SideMenuOptions) {
        host.onDispose(presets.on(() => this._repaint()));
        const onDestroy = (e: any) => this._drop(e?.viewer?.id);
        VIEWER_MANAGER.addHandler("viewer-destroy", onDestroy);
        host.onDispose(() => {
            VIEWER_MANAGER.removeHandler("viewer-destroy", onDestroy);
            for (const id of Array.from(this._ui.keys())) this._drop(id);
        });
    }

    /** The menu of one viewer, as `registerViewerMenu` wants it. */
    build(viewer: any): {id: string; title: string; icon: string; body: Node} | null {
        const viewerId = viewer?.id;
        if (!viewerId) return null;
        // The tab is rebuilt when a slide opens: whatever served the previous one goes first.
        this._drop(viewerId);
        const {host, options} = this;
        const toggle = iconButton("ph-eye", host.t("menu.toggleVisibility"), () => this.toggleVisible());
        // Stable per-viewer ids, so a tutorial can point at them with `[id$=…]`.
        toggle.id = `${viewerId}-annotations-gl-enable-toggle`;
        const settings = iconButton("ph-gear", host.t("menu.settings"), () => options.openSettings());
        settings.id = `${viewerId}-annotations-gl-settings`;

        const classList: HTMLElement = div();
        const classes: HTMLElement = div({class: "px-2 mt-1"},
            div({class: "flex items-center justify-between mb-1"},
                span({class: "text-[10px] uppercase font-bold opacity-50"}, host.t("menu.classes")),
                iconButton("ph-note-pencil", host.t("menu.editPresets"), () => options.openEditor())),
            classList);
        const panel = options.panel?.(viewer) ?? null;
        const panelHost: HTMLElement = div({class: "flex-1 min-h-0 mt-2"});
        if (panel) panelHost.append(panel.create());

        const section = options.section?.(viewer) ?? null;
        const ui: ViewerUI = {viewer, toggle, classes, classList, panelHost, panel, section};
        this._ui.set(viewerId, ui);
        this._paint(ui);
        return {
            id: host.id,
            title: host.t("menu.title"),
            icon: "ph-pencil-simple",
            body: div({class: "flex flex-col w-full h-full"},
                div({class: "flex flex-row items-center justify-between w-full mb-2 px-1"},
                    toggle, h3({class: "text-lg font-bold"}, host.t("menu.title")), div({class: "flex items-center gap-1"}, settings)),
                classes, section?.node ?? null, panelHost),
        };
    }

    panelOf(viewer: any): ViewerPanel | null {
        return this._ui.get(viewer?.id)?.panel ?? null;
    }

    /**
     * Show or hide the annotation layer of every viewer. Undoable, like any
     * other change to what the slide shows. A drawing in progress is finished
     * first: a hidden layer takes no input.
     */
    toggleVisible() {
        const gl = this.host.gl;
        const next = !gl.visible;
        if (!next) for (const layer of gl.layers()) layer.finishDrawing();
        const history = (globalThis as any).APPLICATION_CONTEXT.history;
        history.push(() => gl.setVisible(next), () => gl.setVisible(!next), {name: this.host.t(next ? "history.show" : "history.hide")});
    }

    private _drop(viewerId: string | undefined) {
        const ui = viewerId ? this._ui.get(viewerId) : undefined;
        if (!ui) return;
        this._ui.delete(viewerId!);
        ui.panel?.destroy();
        ui.section?.destroy();
    }

    private _repaint() {
        for (const ui of this._ui.values()) this._paint(ui);
    }

    private _paint(ui: ViewerUI) {
        const {host, presets, options} = this;
        const gl = host.gl;
        ui.toggle.classList.toggle("btn-active", gl.visible);
        ui.toggle.setAttribute("aria-pressed", gl.visible ? "true" : "false");
        const empty = div({class: "text-xs opacity-60 py-2"}, host.t("menu.noPresets"), " ",
            a({class: "link", role: "button", tabindex: 0, onclick: () => options.openEditor()}, host.t("menu.createPreset")));
        ui.classList.replaceChildren(buildBindList(host, presets, {maxHeight: "132px", empty}));
        // A layer that takes no input reads as such, rather than as controls that do nothing.
        const off = !gl.visible || !gl.interactionEnabled;
        for (const el of [ui.classes, ui.panelHost, ...(ui.section ? [ui.section.node] : [])]) {
            el.style.opacity = off ? "0.45" : "";
            el.style.pointerEvents = off ? "none" : "";
            if (off) el.setAttribute("aria-disabled", "true"); else el.removeAttribute("aria-disabled");
        }
    }
}
