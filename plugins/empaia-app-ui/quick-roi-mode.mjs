/**
 * "Draw and analyse" annotation tool.
 *
 * Drawing a region and submitting it are two separate gestures in two separate
 * surfaces (canvas, then the panel behind the plugins menu). For the common case
 * — one region, analyse it now — this tool collapses them: the region is drawn
 * exactly as with the normal drawing tool of the app's ROI shape, and the plugin
 * submits it as soon as the workbench hands back a server id.
 *
 * It IS the engine's built-in drawing tool of that shape — same drawing,
 * undo, snapping and discard behaviour — under its own id: only entering it
 * differs. Relabelling a built-in by setting `id` is the engine's documented
 * way to do that (`Tool.id`, annotations-gl README): built-ins never decide
 * what they draw from their id. The submission itself deliberately lives in the plugin's
 * `annotation-drawn` handler, which compares the drawing tool's id with
 * {@link QUICK_ROI_MODE_ID}; ordinary drawing never auto-submits.
 *
 * A registered tool appears in the annotations toolbar on its own.
 */

/** Tool id — the plugin compares `annotation-drawn`'s `tool` against it. */
export const QUICK_ROI_MODE_ID = "empaia-quick-roi";

/**
 * Register the tool once, if the annotation engine is present.
 * @param {object} plugin the empaia-app-ui plugin instance
 * @return {Function|undefined} the function that unregisters it
 */
export function registerQuickRoiMode(plugin) {
    const annotations = plugin.workbench.getAnnotations();
    if (!annotations?.registerTool) return undefined;
    if (annotations.tools?.get?.(QUICK_ROI_MODE_ID)) return undefined;

    /** The built-in tool drawing the app's ROI shape (rectangle when unknown). */
    const shapeTool = () => {
        const shape = plugin.workbench.roiFactories?.()[0] ?? "rect";
        return annotations.tools.get(shape) ?? annotations.tools.get("rect");
    };

    return annotations.registerTool({
        id: QUICK_ROI_MODE_ID,
        icon: "ph-lightning",
        titleKey: "empaia-app-ui:roi.quickModeName",
        order: 60,
        create: (host) => {
            const tool = shapeTool().create(host);
            tool.id = QUICK_ROI_MODE_ID;
            const activate = tool.onActivate?.bind(tool);
            /**
             * Refuse rather than mislead. The tool promises "one region, one
             * analysis", which only holds when the session is up and the app
             * takes a single region per job — an app that collects several
             * would otherwise get a stream of one-item collections nobody asked
             * for. The RUN verdict, not the draw one: this tool submits a job on
             * release.
             */
            tool.onActivate = () => {
                const reason = plugin.runRefusal({ singleOnly: true });
                if (reason) {
                    Dialogs.show(reason, 6000, Dialogs.MSG_WARN);
                    return false;
                }
                // The class only: switching the tool would leave this one.
                plugin.workbench.selectRoiPreset();
                return activate ? activate() : true;
            };
            return tool;
        },
    });
}
