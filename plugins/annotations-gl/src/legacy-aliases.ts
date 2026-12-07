/**
 * Members of the fabric engine's UI plugin (`gui_annotations`, global
 * `AnnotationsGUI`) that other plugins called, served by this UI.
 *
 * Deprecated: new code uses the WebGL module's API (`singletonModule(...)`) or
 * this plugin's own methods. Each alias calls the WebGL engine directly; none
 * depends on the `annotations-legacy` module.
 *
 * Wire it with `installLegacyAliases(gui)` once the plugin is mounted.
 */

type Gui = any;

/** fabric `Modes` keys / mode ids → the WebGL tool they stand for. */
const MODE_TOOL: Record<string, string> = {
    AUTO: "select", auto: "select",
    FREE_FORM_TOOL_ADD: "brush-add", "fft-add": "brush-add",
    FREE_FORM_TOOL_REMOVE: "brush-remove", "fft-remove": "brush-remove",
    FREE_FORM_TOOL_CORRECT: "brush-correct", "fft-correct": "brush-correct",
    MAGIC_WAND: "magic-wand", "magic-wand": "magic-wand",
    VIEWPORT_SEGMENTATION: "viewport-segmentation", "viewport-segmentation": "viewport-segmentation",
    FIXED_AREA: "fixed-area", "fixed-area": "fixed-area",
    EDIT_SELECTION: "edit", "edit-selection": "edit",
};

let warned = new Set<string>();
function deprecated(gui: Gui, name: string, replacement: string) {
    if (warned.has(name) || warned.size > 100) return;
    warned.add(name);
    gui.log?.("warn", `AnnotationsGUI.${name} is the fabric engine's UI API; use ${replacement}.`);
}

/** The viewer from a viewer, a viewer id/uniqueId, or none (the viewer last worked in). */
function viewerOf(gui: Gui, viewerOrId: unknown): any {
    if (viewerOrId && typeof viewerOrId === "object") return viewerOrId;
    const list: any[] = (globalThis as any).VIEWER_MANAGER?.viewers || [];
    if (viewerOrId !== undefined && viewerOrId !== null) {
        const hit = list.find(v => v?.uniqueId === viewerOrId || v?.id === viewerOrId);
        if (hit) return hit;
    }
    return gui.gl?.activeLayer?.()?.viewer;
}

export function installLegacyAliases(gui: Gui): void {
    const g = globalThis as any;
    if (!g.AnnotationsGUI) g.AnnotationsGUI = gui.constructor;
    let exportScope: "all" | "selected" = "all";

    const define = (name: string, fn: (...args: any[]) => unknown) => {
        if (name in gui) return;
        Object.defineProperty(gui, name, {value: fn, configurable: true, enumerable: false, writable: true});
    };

    /** `importFromFile(changeEvent | File, viewer?)` — the file of an `<input type=file>` change event. */
    define("importFromFile", async (e: any, viewerOrId?: unknown) => {
        deprecated(gui, "importFromFile", "the plugin's files.importFile(file, {viewer})");
        const file: File | undefined = e instanceof Blob ? e as File : e?.target?.files?.[0] ?? e?.dataTransfer?.files?.[0];
        if (!file) return false;
        return gui.files?.importFile?.(file, {viewer: viewerOf(gui, viewerOrId)});
    });

    define("setExportScope", (scope: string) => { exportScope = scope === "selected" ? "selected" : "all"; });

    /** The encoded data of a viewer's annotations (what fabric's `fabric.export` returned). */
    define("getExportData", async (options: any = {}, withObjects = true, withPresets = true, fabric?: any) => {
        deprecated(gui, "getExportData", "singletonModule(...).encode(layer, format, …)");
        const viewer = fabric?.viewer ?? viewerOf(gui, undefined);
        const layer = gui.gl?.layerFor?.(viewer);
        if (!layer) return undefined;
        const format = options?.format || gui.gl.defaultFormat();
        const ids = exportScope === "selected" ? gui.files?.selectionOf?.(layer) : undefined;
        return gui.gl.encode(layer, format, {ids, objects: withObjects, presets: withPresets});
    });

    define("exportToFile", async (withObjects = true, withPresets = true, viewerOrId?: unknown) => {
        deprecated(gui, "exportToFile", "the plugin's files.exportFile({viewer, format, objects, presets, scope})");
        const viewer = viewerOf(gui, viewerOrId);
        if (!viewer) return false;
        const format = gui.getOption?.("ioFormat") || gui.gl.defaultFormat();
        return gui.files?.exportFile?.({viewer, format, objects: !!withObjects, presets: !!withPresets, scope: exportScope});
    });

    define("enableComments", (enabled: boolean) => {
        gui.gl?.updateSettings?.({commentsEnabled: !!enabled});
    });

    /** `switchModeActive(modeId, factory?, isLeftClick)` — a fabric mode id, or CUSTOM with a factory. */
    define("switchModeActive", (id: string, factory?: any, isLeftClick = true) => {
        deprecated(gui, "switchModeActive", "singletonModule(...).setTool(toolId)");
        const engine = gui.gl;
        if (!engine) return false;
        const factoryId = typeof factory === "string" ? factory : factory?.factoryID;
        // The mouse button follows the class bound to it (setActivePreset), not the call.
        void isLeftClick;
        const tool = MODE_TOOL[id] ?? (id === "CUSTOM" || id === "custom" ? factoryId : undefined) ?? `legacy-${id}`;
        return tool && engine.tools?.get?.(tool) ? engine.setTool(tool) : false;
    });

    // setPreferredPresets / addPreferredPreset / removePreferredPreset are the plugin's own methods already.
}

/** For tests. */
export function resetLegacyAliasWarnings() {
    warned = new Set();
}
