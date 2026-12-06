import {tags} from "./env";
import type {Host} from "./env";
import type {PresetController} from "./presets/controller";
import {PresetSwatch} from "./presets/swatch";
import {AUTO_TOOLS, BRUSH_TOOLS, EDIT_TOOL, SELECT_TOOLS, toolSlot} from "./tool-slots";

const {div, p} = tags;

/**
 * The drawing toolbar: undo/redo, the selection tools, shapes, brushes, the
 * automatic tools, edit, the class swatch and the active tool's options. It
 * mirrors the engine's active tool and never keeps one of its own.
 */
export class AnnotationToolbar {
    private readonly _groups: any[] = [];
    private _gModes: any;
    private _gTools: any;
    private _gBrush: any;
    private _choices: Partial<Record<"select" | "shape" | "auto", any>> = {};
    private readonly _custom = new Map<string, any>();
    private _optionsHost!: HTMLElement;
    private _optionsPanel: any;
    private _roiItem: any;
    readonly swatch: PresetSwatch;

    constructor(private readonly host: Host, private readonly presets: PresetController, openEditor: () => void,
                private readonly toggleRoiConstraint: () => void) {
        this.swatch = new PresetSwatch(host, presets, openEditor);
        this._build();
        const gl = host.gl;
        const onTool = (e: any) => this.sync(e.tool);
        const onRegistered = (e: any) => this._addCustom(e.tool?.id);
        const onUnregistered = (e: any) => this._removeCustom(e.tool?.id);
        // A wheel over the slide may have changed a tool setting: its controls follow, without popping open.
        const onState = () => { this._paintEnabled(); this._renderOptions(gl.toolId, false); };
        gl.addHandler("tool", onTool);
        gl.addHandler("tool-registered", onRegistered);
        gl.addHandler("tool-unregistered", onUnregistered);
        gl.addHandler("state", onState);
        host.onDispose(() => {
            gl.removeHandler("tool", onTool);
            gl.removeHandler("tool-registered", onRegistered);
            gl.removeHandler("tool-unregistered", onUnregistered);
            gl.removeHandler("state", onState);
        });
        this.sync(gl.toolId);
        this._paintEnabled();
    }

    private _registered(ids: readonly string[]): string[] {
        return ids.filter(id => !!this.host.gl.tools.get(id));
    }

    private _item(id: string, onClick?: () => void): any {
        const gl = this.host.gl;
        const desc = gl.tools.get(id);
        const title = gl.toolTitle(id);
        return new UI.ToolbarItem({itemID: id, icon: desc?.icon ?? "ph-shapes", label: title, tooltip: title, ...(onClick ? {onClick} : {})});
    }

    private _choice(slot: "select" | "shape" | "auto", itemID: string, ids: string[]): any | null {
        if (!ids.length) return null;
        const choice = new UI.ToolbarChoiceGroup({
            headerMode: "selectOrExpand",
            itemID,
            defaultSelected: ids[0],
            onChange: (id: string) => this.switchTool(id),
        }, ...ids.map(id => this._item(id)));
        this._choices[slot] = choice;
        return choice;
    }

    private _build() {
        const {host} = this;
        const pid = host.id;
        const history = (globalThis as any).APPLICATION_CONTEXT.history;
        const gHistory = new UI.ToolbarGroup({id: `${pid}-g-history`},
            new UI.ToolbarItem({id: `${pid}-undo`, icon: "ph-arrow-counter-clockwise", label: host.t("toolbar.undo"), onClick: () => history.undo()}),
            new UI.ToolbarItem({id: `${pid}-redo`, icon: "ph-arrow-clockwise", label: host.t("toolbar.redo"), onClick: () => history.redo()}));

        const gModes = this._gModes = new UI.ToolbarGroup({id: `${pid}-g-modes`, itemID: "g-modes", selectable: true, defaultSelected: "cg-select"});
        this._choice("select", "cg-select", this._registered(SELECT_TOOLS))?.attachTo(gModes);
        this._choice("shape", "cg-shapes", this._registered(host.shapes))?.attachTo(gModes);
        const brushes = this._registered(BRUSH_TOOLS);
        if (brushes.length) {
            this._gBrush = new UI.ToolbarGroup({id: `${pid}-g-brush`, itemID: "g-brush", selectable: true},
                ...brushes.map(id => this._item(id, () => this.switchTool(id))));
            this._gBrush.attachTo(gModes);
        }
        this._choice("auto", "cg-auto", this._registered(AUTO_TOOLS))?.attachTo(gModes);
        // Tools an extension registered get a plain button: they need no toolbar code of their own.
        for (const desc of host.gl.tools.list()) this._addCustom(desc.id);

        this._optionsHost = div({class: "w-full h-full text-sm flex flex-col gap-2"});
        this._optionsPanel = new UI.ToolbarPanelButton({
            id: `${pid}-tool-options`,
            itemID: `${pid}-tool-options`,
            icon: "ph-sliders",
            label: host.t("toolbar.toolOptions"),
            // Arbitrary widths: the theme spacing scale stops at 4, so `w-80` never compiles
            // and the panel would shrink-to-fit its 32px anchor (tall column when vertical).
            panelClass: "w-[20rem] max-w-[calc(100vw-1rem)] max-h-[60vh] overflow-y-auto space-y-2",
        }, this._optionsHost);

        // Edit is not a way of creating, so it sits with the class swatch and the tool options.
        const edit = host.gl.tools.get(EDIT_TOOL)
            ? [this._item(EDIT_TOOL, () => this.switchTool(host.gl.toolId === EDIT_TOOL ? "select" : EDIT_TOOL))] : [];
        const gTools = this._gTools = new UI.ToolbarGroup({id: `${pid}-g-tools`, itemID: "g-tools", selectable: true},
            ...edit, this.swatch.button, this._optionsPanel);

        // "Draw only inside regions of interest": a switch, not a tool. It renders as one (a status
        // light, aria-pressed, a tooltip naming the state) behind a separator of its own.
        this._roiItem = new UI.ToolbarItem({id: `${pid}-roi-constraint`, icon: "ph-crop", label: host.t("roi.constraintStateOff"),
            toggle: true, onClick: () => this.toggleRoiConstraint()});
        const gRoi = new UI.ToolbarGroup({id: `${pid}-g-roi`}, this._roiItem);

        this._groups.push(gHistory, gModes, gTools, gRoi);
        USER_INTERFACE.Tools.setMenu(pid, "annotations-gl-tool-bar", host.t("toolbar.title"),
            [gHistory, new UI.ToolbarSeparator(), gModes, new UI.ToolbarSeparator(), gTools, new UI.ToolbarSeparator(), gRoi], "draw");
        this.swatch.refresh();
    }

    private _addCustom(id: string | undefined) {
        if (!id || !this._gModes || this._custom.has(id) || toolSlot(id, this.host.shapes) !== "custom") return;
        // A built-in shape the deployment left out of `factories` is withheld, not a tool of its own.
        const desc = this.host.gl.tools.get(id);
        if (!desc || desc.builtin) return;
        const item = this._item(id, () => this.switchTool(id));
        this._custom.set(id, item);
        item.attachTo(this._gModes);
    }

    private _removeCustom(id: string | undefined) {
        const item = id ? this._custom.get(id) : undefined;
        if (!item) return;
        this._custom.delete(id!);
        item.remove?.();
    }

    /**
     * Switch the tool in every viewer. A drawing in progress is finished first
     * rather than thrown away, and a drawing tool gets a class to draw with.
     */
    switchTool(id: string) {
        const gl = this.host.gl;
        for (const layer of gl.layers()) layer.finishDrawing();
        const slot = toolSlot(id, this.host.shapes);
        if (slot !== "select" && slot !== "edit") this.presets.ensureBound("primary");
        // A refused switch (editing is off, the tool said no) leaves the engine where it was: show that.
        if (!gl.setTool(id)) this.sync(gl.toolId);
    }

    /** Make the toolbar show `id` as the active tool, without switching anything. */
    sync(id: string) {
        if (!this._gModes) return;
        const slot = toolSlot(id, this.host.shapes);
        this._gTools?.setSelected(slot === "edit" ? EDIT_TOOL : null, false);
        if (slot === "edit") {
            this._gModes.setSelected(null, false);
        } else if (slot === "select" || slot === "shape" || slot === "auto") {
            this._gModes.setSelected({select: "cg-select", shape: "cg-shapes", auto: "cg-auto"}[slot], false);
            this._choices[slot]?.setSelected(id, false, false);
        } else if (slot === "brush") {
            this._gModes.setSelected("g-brush", false);
            this._gBrush?.setSelected(id, false);
        } else {
            this._gModes.setSelected(id, false);
        }
        this._renderOptions(id, true);
    }

    /**
     * The active tool's own controls (a brush size, a threshold). The panel
     * shows — and opens — only for a tool that has some.
     */
    private _renderOptions(id: string, open: boolean) {
        const gl = this.host.gl;
        const desc = gl.tools.get(id);
        const layer = gl.activeLayer();
        const tool = layer?.toolById(id);
        let node: Node | null = null;
        if (desc?.controls && layer && tool) {
            try {
                const built = desc.controls({host: (layer as any).toolHost, tool, refresh: () => this._renderOptions(id, false)});
                node = built ? UI.BaseComponent.toNode(built) : null;
            } catch (e) {
                this.host.log("warn", `controls of tool '${id}' failed:`, e);
            }
        }
        if (!node) {
            this._optionsHost.replaceChildren();
            this._optionsPanel.setVisible(false);
            return;
        }
        const hintKey = desc?.hintKey ?? (desc?.builtin ? `${gl.id}:ui.tools.hint.${id}` : undefined);
        const hint = hintKey ? p({class: "text-xs opacity-70"}, $.t(hintKey)) : null;
        this._optionsHost.replaceChildren(...(hint ? [hint, node] : [node]));
        this._optionsPanel.setVisible(true);
        if (open && !this._optionsPanel.isOpen()) this._optionsPanel.open();
    }

    private _paintEnabled() {
        const gl = this.host.gl;
        const on = gl.visible && gl.interactionEnabled;
        for (const g of this._groups) g.setClass?.("availability", on ? "" : "opacity-50 pointer-events-none");
        const clip = gl.settings.roiConstraint === "clip";
        this._roiItem?.setPressed(clip, this.host.t(clip ? "roi.constraintStateOn" : "roi.constraintStateOff"));
    }
}
