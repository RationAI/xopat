import { ViewerSelectionState } from "./viewer-selection-state";

export class ViewerInspectorController {
    private static readonly INSPECTOR_RADIUS_MIN = 24;
    private static readonly INSPECTOR_RADIUS_MAX = 320;
    private static readonly INSPECTOR_ALLOWED_MODES = new Set(["reveal-inside", "reveal-outside", "lens-zoom"]);
    /** Badge glyph per mode: what the inspector does to the overlay under the pointer. */
    private static readonly INSPECTOR_BADGE_ICONS: Record<string, string> = {
        "reveal-inside": "ph-eye",
        "reveal-outside": "ph-eye-slash",
        "lens-zoom": "ph-magnifying-glass-plus",
    };
    private static readonly VALUE_INSPECTOR_PANEL_ID_PREFIX = "xopat-value-inspector";
    private static readonly VALUE_INSPECTOR_PLUGIN_ID = "__xopat_value_inspector__";
    private static readonly VALUE_INSPECTOR_THROTTLE_MS = 60;
    private static readonly TOOLS_SECTION = "inspect";
    private static readonly VALUE_INSPECTOR_ITEM = "value-inspector";
    private static readonly VISUALIZATION_INSPECTOR_ITEM = "visualization-inspector";

    constructor(
        private readonly appContext: ApplicationContext,
        private readonly getConfig: () => any
    ) {}

    registerViewerHooks(viewerManager: any) {
        viewerManager.addHandler("viewer-create", (event: any) => {
            if (event?.viewer) {
                this.ensureViewerVisualizationInspectorTracking(event.viewer);
                this.ensureViewerValueInspectorTracking(event.viewer);
            }
        });
        viewerManager.addHandler("after-open", () => {
            if (this.appContext.getOption("visualizationInspectorEnabled")) {
                this.refreshVisualizationInspector();
            }
            if (this.appContext.getOption("valueInspectorEnabled")) {
                this.refreshValueInspector();
            }
        });
    }

    registerUtilities() {
        // Not inspector-specific: any consumer rendering "overlays only" needs
        // the same background/visualization boundary (e.g. the annotation
        // viewport-segmentation offscreen pass).
        window.UTILITIES.getBackgroundShaderSplitIndex = (viewer: OpenSeadragon.Viewer) =>
            this.getBackgroundShaderSplitIndex(viewer);
        window.UTILITIES.getBackgroundShaderIds = (viewer: OpenSeadragon.Viewer) =>
            this.getBackgroundShaderIds(viewer);

        window.UTILITIES.toggleVisualizationInspector = (enabled?: boolean) => {
            const next = enabled === undefined
                ? !this.appContext.getOption("visualizationInspectorEnabled")
                : !!enabled;

            this.appContext.setOption("visualizationInspectorEnabled", next);
            this.refreshVisualizationInspector();
            UTILITIES.syncSessionToUrl(false);
            return next;
        };

        window.UTILITIES.setVisualizationInspectorRadius = (radiusPx: number) => {
            const next = Math.max(
                ViewerInspectorController.INSPECTOR_RADIUS_MIN,
                Math.min(ViewerInspectorController.INSPECTOR_RADIUS_MAX, Math.round(Number(radiusPx) || 96))
            );

            this.appContext.setOption("visualizationInspectorRadiusPx", next);
            this.refreshVisualizationInspector();
            UTILITIES.syncSessionToUrl(false);
            return next;
        };

        window.UTILITIES.adjustVisualizationInspectorRadius = (deltaPx: number) => {
            return window.UTILITIES.setVisualizationInspectorRadius(this.getVisualizationInspectorRadius() + deltaPx);
        };

        window.UTILITIES.setVisualizationInspectorMode = (mode: string) => {
            const next = typeof mode === "string" && ViewerInspectorController.INSPECTOR_ALLOWED_MODES.has(mode)
                ? mode
                : "reveal-inside";

            this.appContext.setOption("visualizationInspectorMode", next);
            this.refreshVisualizationInspector();
            UTILITIES.syncSessionToUrl(false);
            return next;
        };

        window.UTILITIES.toggleValueInspector = (enabled?: boolean) => {
            const next = enabled === undefined
                ? !this.appContext.getOption("valueInspectorEnabled")
                : !!enabled;

            this.appContext.setOption("valueInspectorEnabled", next);
            this.refreshValueInspector();
            UTILITIES.syncSessionToUrl(false);
            return next;
        };
    }

    /**
     * Mount the inspector controls in the app-bar "Tools" category. The Tools
     * tab is a generic multi-owner registry (profilers, inspectors, dev tools);
     * the inspectors own their entries here rather than living in the Edit menu.
     */
    registerInspectorMenu() {
        const Tools = USER_INTERFACE.AppBar?.Tools;
        if (!Tools?.register) {
            return;
        }

        Tools.register(ViewerInspectorController.VALUE_INSPECTOR_ITEM, {
            section: ViewerInspectorController.TOOLS_SECTION,
            sectionTitle: $.t("inspector.section"),
            icon: "ph-crosshair",
            label: $.t("inspector.valueInspector"),
            hint: $.t("inspector.valueInspectorHint"),
            onClick: () => {
                UTILITIES.toggleValueInspector();
            },
        });

        Tools.register(ViewerInspectorController.VISUALIZATION_INSPECTOR_ITEM, {
            section: ViewerInspectorController.TOOLS_SECTION,
            sectionTitle: $.t("inspector.section"),
            icon: "ph-eye",
            label: $.t("inspector.visualizationInspector"),
            children: [
                {
                    id: "visualization-inspector-toggle",
                    icon: "ph-power",
                    label: $.t("inspector.toggle"),
                    onClick: () => {
                        UTILITIES.toggleVisualizationInspector();
                    }
                },
                {
                    id: "visualization-inspector-mode",
                    icon: "ph-circle-half",
                    label: $.t("inspector.revealMode"),
                    childSelectionStyle: "check",
                    children: [
                        {
                            id: "visualization-inspector-mode-inclusive",
                            icon: "ph-circle",
                            label: $.t("inspector.inclusiveReveal"),
                            onClick: () => {
                                UTILITIES.setVisualizationInspectorMode("reveal-inside");
                            }
                        },
                        {
                            id: "visualization-inspector-mode-exclusive",
                            icon: "ph-circle-notch",
                            label: $.t("inspector.exclusiveReveal"),
                            onClick: () => {
                                UTILITIES.setVisualizationInspectorMode("reveal-outside");
                            }
                        }
                    ]
                },
                {
                    id: "visualization-inspector-radius-down",
                    icon: "ph-minus",
                    label: $.t("inspector.smallerRadius"),
                    onClick: () => {
                        UTILITIES.adjustVisualizationInspectorRadius(-24);
                    }
                },
                {
                    id: "visualization-inspector-radius-up",
                    icon: "ph-plus",
                    label: $.t("inspector.largerRadius"),
                    onClick: () => {
                        UTILITIES.adjustVisualizationInspectorRadius(24);
                    }
                }
            ],
        });

        this.refreshInspectorMenu();
    }

    /**
     * Sync the Tools-menu inspector entries with the current option state.
     * Top-level labels go through the Tools API (keeps its entry cache in sync);
     * nested children (toggle/mode/radius) are mutated on the Dropdown tab
     * directly, since the Tools API only relabels top-level entries.
     */
    refreshInspectorMenu() {
        const Tools = USER_INTERFACE.AppBar?.Tools;
        const tab = Tools?.getTab?.();
        if (!Tools || !tab) {
            return;
        }

        const inspectorEnabled = !!this.appContext.getOption("visualizationInspectorEnabled");
        const inspectorMode = this.appContext.getOption("visualizationInspectorMode");
        const inspectorRadius = Number(this.appContext.getOption("visualizationInspectorRadiusPx")) || 96;
        const valueInspectorEnabled = !!this.appContext.getOption("valueInspectorEnabled");

        Tools.setLabel(
            ViewerInspectorController.VALUE_INSPECTOR_ITEM,
            valueInspectorEnabled ? $.t("inspector.valueInspectorOn") : $.t("inspector.valueInspectorOff")
        );

        const inspectorItem = tab.getItem?.(ViewerInspectorController.VISUALIZATION_INSPECTOR_ITEM);
        if (inspectorItem && Array.isArray(inspectorItem.children)) {
            for (const child of inspectorItem.children) {
                child.selected = false;
            }

            const modeParent = inspectorItem.children.find((child: any) => child.id === "visualization-inspector-mode");
            if (modeParent && Array.isArray(modeParent.children)) {
                for (const child of modeParent.children) {
                    child.selected = false;
                }

                tab.setItemSelected("visualization-inspector-mode-inclusive", false);
                tab.setItemSelected("visualization-inspector-mode-exclusive", false);

                const inclusiveChild = modeParent.children.find((child: any) => child.id === "visualization-inspector-mode-inclusive");
                const exclusiveChild = modeParent.children.find((child: any) => child.id === "visualization-inspector-mode-exclusive");
                if (inspectorMode === "reveal-outside") {
                    if (exclusiveChild) exclusiveChild.selected = true;
                    tab.setItemSelected("visualization-inspector-mode-exclusive", true);
                } else {
                    if (inclusiveChild) inclusiveChild.selected = true;
                    tab.setItemSelected("visualization-inspector-mode-inclusive", true);
                }

                modeParent.label = inspectorMode === "reveal-outside"
                    ? $.t("inspector.revealModeExclusive")
                    : $.t("inspector.revealModeInclusive");
            }

            const toggleChild = inspectorItem.children.find((child: any) => child.id === "visualization-inspector-toggle");
            if (toggleChild) {
                toggleChild.label = inspectorEnabled ? $.t("inspector.turnOff") : $.t("inspector.turnOn");
            }

            const radiusDownChild = inspectorItem.children.find((child: any) => child.id === "visualization-inspector-radius-down");
            if (radiusDownChild) {
                radiusDownChild.label = $.t("inspector.smallerRadiusPx", { px: inspectorRadius });
                radiusDownChild.disabled = inspectorRadius <= 24;
            }

            const radiusUpChild = inspectorItem.children.find((child: any) => child.id === "visualization-inspector-radius-up");
            if (radiusUpChild) {
                radiusUpChild.label = $.t("inspector.largerRadiusPx", { px: inspectorRadius });
                radiusUpChild.disabled = inspectorRadius >= 320;
            }
        }

        Tools.setLabel(
            ViewerInspectorController.VISUALIZATION_INSPECTOR_ITEM,
            inspectorEnabled
                ? (inspectorMode === "reveal-outside"
                    ? $.t("inspector.visualizationInspectorExclusive")
                    : $.t("inspector.visualizationInspectorInclusive"))
                : $.t("inspector.visualizationInspectorOff")
        );
    }

    refreshVisualizationInspector() {
        for (const viewer of window.VIEWER_MANAGER?.viewers || []) {
            this.applyViewerVisualizationInspector(viewer);
        }
        this.refreshInspectorMenu();
    }

    refreshValueInspector() {
        for (const viewer of window.VIEWER_MANAGER?.viewers || []) {
            if (this.getValueInspectorEnabled()) {
                this.renderViewerValueInspector(viewer);
            } else {
                this.hideViewerValueInspector(viewer);
            }
        }
        this.refreshInspectorMenu();
    }

    private countNestedShaderLayers(shaderConfig: any): number {
        if (!shaderConfig || typeof shaderConfig !== "object") {
            return 0;
        }

        let count = 1;
        if (shaderConfig.shaders && typeof shaderConfig.shaders === "object" && !Array.isArray(shaderConfig.shaders)) {
            for (const childShaderConfig of Object.values(shaderConfig.shaders)) {
                count += this.countNestedShaderLayers(childShaderConfig);
            }
        }
        return count;
    }

    private getViewerInspectorBackgroundIndices(viewer: OpenSeadragon.Viewer): number[] {
        const manager = window.VIEWER_MANAGER;
        const activeBackgroundSelection = ViewerSelectionState.normalizeSelectionValue(
            this.appContext.getOption("activeBackgroundIndex", undefined, true, true)
        ) || [];

        if (activeBackgroundSelection.length < 2 || !manager?.getViewerSlotIndex) {
            return activeBackgroundSelection.filter(Number.isInteger) as number[];
        }

        const viewerIndex = manager.getViewerSlotIndex(viewer);
        if (!Number.isInteger(viewerIndex) || viewerIndex < 0) {
            return activeBackgroundSelection.filter(Number.isInteger) as number[];
        }

        const selected = activeBackgroundSelection[viewerIndex];
        return Number.isInteger(selected) ? [selected as number] : [];
    }

    /**
     * Number of leading entries in the viewer's shader-layer order that belong
     * to the active background(s). `assembleRenderOutput` emits backgrounds
     * before visualizations, so this index IS the background/visualization
     * boundary: `getShaderLayerOrder().slice(splitIndex)` is exactly the
     * visualization stack.
     *
     * Public because it is the only supported way to tell the two apart.
     * Renderer ids are namespaced per viewer (`v<viewer.id>_`) and sanitized,
     * so matching config background ids against the live order silently
     * matches nothing — position is the reliable signal, not the id.
     * Exposed as `UTILITIES.getBackgroundShaderSplitIndex`.
     */
    getBackgroundShaderSplitIndex(viewer: OpenSeadragon.Viewer): number {
        return this.getViewerInspectorShaderSplitIndex(viewer);
    }

    /**
     * Renderer ids (as `getShaderLayerOrder()` reports them) of the viewer's
     * BACKGROUND layers, in render order. Unlike the split index this holds for
     * an OVERLAID virtual split, whose per-region stacks interleave background
     * and visualization layers: the open pipeline records the background ids
     * as it assembles them (`viewer.__backgroundShaderIds`). Falls back to the
     * positional split for a renderer the pipeline did not configure.
     * Exposed as `UTILITIES.getBackgroundShaderIds`.
     */
    getBackgroundShaderIds(viewer: OpenSeadragon.Viewer): string[] {
        const renderer = (viewer as any)?.drawer?.renderer;
        const order: string[] = Array.isArray(renderer?.getShaderLayerOrder?.()) ? renderer.getShaderLayerOrder() : [];
        const recorded = (viewer as any)?.__backgroundShaderIds;
        if (recorded instanceof Set) {
            return order.filter(id => recorded.has(id));
        }
        return order.slice(0, Math.max(0, this.getViewerInspectorShaderSplitIndex(viewer)));
    }

    private getViewerInspectorShaderSplitIndex(viewer: OpenSeadragon.Viewer): number {
        let count = 0;
        const config = this.getConfig();

        for (const bgIndex of this.getViewerInspectorBackgroundIndices(viewer)) {
            const background = config.background?.[bgIndex];
            if (!background) continue;

            let shaders = background.shaders;
            if (!Array.isArray(shaders) || shaders.length < 1) {
                shaders = [{ type: "identity" }];
            }

            for (const shaderConfig of shaders) {
                count += this.countNestedShaderLayers(shaderConfig);
            }
        }

        return count;
    }

    private getVisualizationInspectorMode() {
        const mode = this.appContext.getOption("visualizationInspectorMode");
        return typeof mode === "string" && ViewerInspectorController.INSPECTOR_ALLOWED_MODES.has(mode) ? mode : "reveal-inside";
    }

    private getVisualizationInspectorRadius() {
        const radius = Number(this.appContext.getOption("visualizationInspectorRadiusPx"));
        return Math.max(
            ViewerInspectorController.INSPECTOR_RADIUS_MIN,
            Math.min(ViewerInspectorController.INSPECTOR_RADIUS_MAX, Number.isFinite(radius) ? radius : 96)
        );
    }

    private getVisualizationInspectorLensZoom() {
        const lensZoom = Number(this.appContext.getOption("visualizationInspectorLensZoom"));
        return Math.max(1, Number.isFinite(lensZoom) ? lensZoom : 2);
    }

    private viewerSupportsVisualizationInspector(viewer: OpenSeadragon.Viewer | undefined | null) {
        return !!(
            viewer?.drawer &&
            typeof viewer.drawer.getType === "function" &&
            viewer.drawer.getType() === "flex-renderer" &&
            typeof (viewer.drawer as any).setInspectorState === "function"
        );
    }

    private clearViewerVisualizationInspector(viewer: OpenSeadragon.Viewer | undefined | null) {
        if (!this.viewerSupportsVisualizationInspector(viewer)) {
            return false;
        }

        this.hideInspectorBadge(viewer!);

        // Idempotent: __xopatInspectorLastClientPoint is set only while inspector
        // state is active. If there's no point recorded, the drawer state is
        // already cleared and re-calling clearInspectorState would trigger a
        // redrawCallback on every mouse move while the inspector is disabled.
        if (!(viewer as any).__xopatInspectorLastClientPoint) {
            return false;
        }

        delete (viewer as any).__xopatInspectorLastClientPoint;
        if (typeof (viewer!.drawer as any).clearInspectorState === "function") {
            (viewer!.drawer as any).clearInspectorState();
        } else {
            (viewer!.drawer as any).setInspectorState(undefined);
        }
        return true;
    }

    private buildViewerVisualizationInspectorState(
        viewer: OpenSeadragon.Viewer,
        clientPoint: { x: number; y: number }
    ) {
        if (!this.appContext.getOption("visualizationInspectorEnabled")) {
            return undefined;
        }

        const drawer = viewer.drawer as any;
        const canvas = drawer?.canvas as HTMLCanvasElement | undefined;
        if (!canvas) {
            return undefined;
        }

        const rect = canvas.getBoundingClientRect();
        if (!rect.width || !rect.height) {
            return undefined;
        }

        const localX = clientPoint.x - rect.left;
        const localY = clientPoint.y - rect.top;
        if (localX < 0 || localX > rect.width || localY < 0 || localY > rect.height) {
            return undefined;
        }

        // centerPx must match gl_FragCoord.xy (framebuffer pixels, bottom-left origin),
        // not CSS pixels — otherwise the lens drifts by (1 - 1/DPR) on high-DPI screens.
        const centerPx = drawer.clientPointToFramebufferPx({
            clientX: clientPoint.x,
            clientY: clientPoint.y,
        });

        const pixelScale = (canvas.width / rect.width + canvas.height / rect.height) / 2;
        const radiusPx = this.getVisualizationInspectorRadius() * pixelScale;
        return {
            enabled: true,
            mode: this.getVisualizationInspectorMode(),
            centerPx,
            radiusPx,
            featherPx: Math.max(8 * pixelScale, Math.round(radiusPx * 0.18)),
            lensZoom: this.getVisualizationInspectorLensZoom(),
            shaderSplitIndex: this.getViewerInspectorShaderSplitIndex(viewer),
        };
    }

    private applyViewerVisualizationInspector(
        viewer: OpenSeadragon.Viewer | undefined | null,
        clientPoint?: { x: number; y: number } | null
    ) {
        if (!this.viewerSupportsVisualizationInspector(viewer)) {
            return false;
        }

        if (!this.appContext.getOption("visualizationInspectorEnabled")) {
            return this.clearViewerVisualizationInspector(viewer);
        }

        if (clientPoint) {
            (viewer as any).__xopatInspectorLastClientPoint = clientPoint;
        }

        const effectivePoint = clientPoint || (viewer as any).__xopatInspectorLastClientPoint;
        if (!effectivePoint) {
            return this.clearViewerVisualizationInspector(viewer);
        }

        const state = this.buildViewerVisualizationInspectorState(viewer!, effectivePoint);
        if (!state) {
            return this.clearViewerVisualizationInspector(viewer);
        }

        (viewer!.drawer as any).setInspectorState(state);
        this.placeInspectorBadge(viewer!, effectivePoint);
        return true;
    }

    /**
     * Mark the pointer while the inspector alters what is drawn around it, so
     * overlays that vanish or appear there are not mistaken for the data.
     *
     * A badge beside the pointer rather than a CSS cursor: the annotation
     * canvases and viewer tools own the cursor and would override or lose it.
     */
    private placeInspectorBadge(viewer: OpenSeadragon.Viewer, clientPoint: { x: number; y: number }) {
        let badge = (viewer as any).__xopatInspectorBadge as HTMLElement | undefined;
        if (!badge) {
            badge = document.createElement("div");
            badge.className = "xopat-inspector-badge";
            badge.setAttribute("aria-hidden", "true");
            badge.appendChild(document.createElement("i"));
            viewer.container.appendChild(badge);
            (viewer as any).__xopatInspectorBadge = badge;
        }

        const mode = this.getVisualizationInspectorMode();
        if (badge.dataset.mode !== mode) {
            badge.dataset.mode = mode;
            badge.firstElementChild!.className = `ph-light ${ViewerInspectorController.INSPECTOR_BADGE_ICONS[mode]}`;
        }

        // Below-right of the pointer, flipped where the viewport edge would clip it.
        const offset = 14, size = 24;
        const rect = viewer.container.getBoundingClientRect();
        const place = (at: number, extent: number) => at + offset + size > extent ? at - offset - size : at + offset;
        const x = place(clientPoint.x - rect.left, rect.width);
        const y = place(clientPoint.y - rect.top, rect.height);
        badge.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
        badge.style.display = "flex";
    }

    private hideInspectorBadge(viewer: OpenSeadragon.Viewer) {
        const badge = (viewer as any).__xopatInspectorBadge as HTMLElement | undefined;
        if (badge) badge.style.display = "none";
    }

    private ensureViewerVisualizationInspectorTracking(viewer: OpenSeadragon.Viewer | undefined | null) {
        if (!viewer || !this.viewerSupportsVisualizationInspector(viewer) || (viewer as any).__xopatInspectorTracker) {
            return;
        }

        (viewer as any).__xopatInspectorTracker = new OpenSeadragon.MouseTracker({
            element: viewer.container,
            moveHandler: (event: any) => {
                // Hot path — fires per mouse move. Skip all work when the
                // inspector is disabled so we don't keep nudging the drawer's
                // redrawCallback (which would re-render the whole viewer).
                if (!this.appContext.getOption("visualizationInspectorEnabled")) {
                    return;
                }

                const original = event?.originalEvent as MouseEvent | undefined;
                if (!original) return;

                this.applyViewerVisualizationInspector(viewer, {
                    x: original.clientX ?? original.x,
                    y: original.clientY ?? original.y,
                });
            },
            leaveHandler: () => {
                this.clearViewerVisualizationInspector(viewer);
            }
        });

        viewer.addOnceHandler?.("destroy", () => {
            try {
                (viewer as any).__xopatInspectorTracker?.destroy?.();
            } catch (error) {
                console.warn("Visualization inspector tracker destroy failed.", error);
            }
            delete (viewer as any).__xopatInspectorTracker;
            (viewer as any).__xopatInspectorBadge?.remove();
            delete (viewer as any).__xopatInspectorBadge;
            delete (viewer as any).__xopatInspectorLastClientPoint;
        });
    }

    private getValueInspectorEnabled() {
        return !!this.appContext.getOption("valueInspectorEnabled");
    }

    private getViewerValueInspectorPanelId(viewer: OpenSeadragon.Viewer) {
        return `${ViewerInspectorController.VALUE_INSPECTOR_PANEL_ID_PREFIX}-${UTILITIES.sanitizeID(String(viewer.uniqueId || viewer.id || "viewer"))}`;
    }

    private getViewerSelectionIndex(
        viewer: OpenSeadragon.Viewer,
        optionKey: "activeBackgroundIndex"
    ): number | undefined {
        return ViewerSelectionState.getViewerSelectionIndex(viewer, optionKey, this.appContext);
    }

    private getViewerValueInspectorSelectionIndex(viewer: OpenSeadragon.Viewer): number | undefined {
        return ViewerSelectionState.getViewerVisualizationIndex(viewer, this.appContext);
    }

    private getViewerValueInspectorVisualization(viewer: OpenSeadragon.Viewer): VisualizationItem | undefined {
        const index = this.getViewerValueInspectorSelectionIndex(viewer);
        const config = this.getConfig();
        return Number.isInteger(index) ? config.visualizations?.[index as number] : undefined;
    }

    private formatPixelValue(pixel?: ArrayLike<number> | null) {
        if (!pixel || pixel.length < 4) {
            return $.t("inspector.panel.na");
        }
        return `R${pixel[0]} G${pixel[1]} B${pixel[2]} A${pixel[3]}`;
    }

    private escapeHtml(value: any) {
        return String(value ?? "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    private sampleCanvasPixel(
        canvas: HTMLCanvasElement | undefined | null,
        clientPoint: { x: number; y: number },
        viewer: OpenSeadragon.Viewer,
        cacheKey: string
    ): Uint8ClampedArray | undefined {
        if (!canvas) {
            return undefined;
        }

        const rect = canvas.getBoundingClientRect();
        if (!rect.width || !rect.height) {
            return undefined;
        }

        const relativeX = clientPoint.x - rect.left;
        const relativeY = clientPoint.y - rect.top;
        if (relativeX < 0 || relativeX > rect.width || relativeY < 0 || relativeY > rect.height) {
            return undefined;
        }

        const sampleX = Math.max(0, Math.min(canvas.width - 1, Math.floor(relativeX * (canvas.width / rect.width))));
        const sampleY = Math.max(0, Math.min(canvas.height - 1, Math.floor(relativeY * (canvas.height / rect.height))));

        let sampler = (viewer as any)[cacheKey];
        if (!sampler) {
            const sampleCanvas = document.createElement("canvas");
            sampleCanvas.width = 1;
            sampleCanvas.height = 1;
            sampler = {
                canvas: sampleCanvas,
                context: sampleCanvas.getContext("2d", { willReadFrequently: true })
            };
            (viewer as any)[cacheKey] = sampler;
        }

        if (!sampler?.context) {
            return undefined;
        }

        try {
            sampler.context.clearRect(0, 0, 1, 1);
            sampler.context.drawImage(canvas, sampleX, sampleY, 1, 1, 0, 0, 1, 1);
            return sampler.context.getImageData(0, 0, 1, 1).data;
        } catch (error) {
            if (!(viewer as any).__xopatValueInspectorCanvasWarned) {
                (viewer as any).__xopatValueInspectorCanvasWarned = true;
                console.warn("Value inspector pixel sampling is unavailable for this viewer.", error);
            }
            return undefined;
        }
    }

    private sampleViewerBackgroundPixel(
        viewer: OpenSeadragon.Viewer,
        clientPoint: { x: number; y: number }
    ): Uint8ClampedArray | undefined {
        const image = viewer.scalebar?.getReferencedTiledImage?.() || viewer.world?.getItemAt?.(0);
        if (!image) {
            return undefined;
        }

        const screen = new OpenSeadragon.Point(clientPoint.x, clientPoint.y);
        const viewportPosition = viewer.viewport.windowToViewportCoordinates(screen);
        const tiles = image.lastDrawn || [];

        let tile;
        for (const candidate of tiles) {
            if (candidate?.bounds?.containsPoint?.(viewportPosition)) {
                tile = candidate;
                break;
            }
        }

        if (!tile) {
            return undefined;
        }

        try {
            const context = tile.getCanvasContext?.();
            const tileCanvas = context?.canvas;
            if (!context || !tileCanvas) {
                return undefined;
            }

            const x = screen.x - tile.position.x;
            const y = screen.y - tile.position.y;
            const relativeX = Math.max(0, Math.min(tileCanvas.width - 1, Math.round((x / tile.size.x) * tileCanvas.width)));
            const relativeY = Math.max(0, Math.min(tileCanvas.height - 1, Math.round((y / tile.size.y) * tileCanvas.height)));
            return context.getImageData(relativeX, relativeY, 1, 1).data;
        } catch (error) {
            if (!(viewer as any).__xopatValueInspectorBackgroundWarned) {
                (viewer as any).__xopatValueInspectorBackgroundWarned = true;
                console.warn("Value inspector background sampling is unavailable for this viewer.", error);
            }
            return undefined;
        }
    }

    private getViewerValueInspectorShaderSummary(viewer: OpenSeadragon.Viewer): string[] {
        const renderer = (viewer as any)?.drawer?.renderer;
        if (!renderer) {
            return [];
        }

        const entries: string[] = [];
        if (typeof renderer.forEachShaderLayerWithContext === "function") {
            renderer.forEachShaderLayerWithContext(
                renderer.getAllShaders?.(),
                renderer.getShaderLayerOrder?.(),
                (_shaderLayer: any, shaderId: string, shaderConfig: any) => {
                    const label = shaderConfig?.name || shaderId;
                    const type = shaderConfig?.type ? ` (${shaderConfig.type})` : "";
                    entries.push(`${label}${type}`);
                }
            );
            return entries;
        }

        const allShaders = renderer.getAllShaders?.() || {};
        const shaderOrder = renderer.getShaderLayerOrder?.() || Object.keys(allShaders);
        for (const shaderId of shaderOrder) {
            const shader = allShaders[shaderId];
            const shaderConfig = shader?.getConfig?.(shaderId) || shader?.getConfig?.() || {};
            const label = shaderConfig?.name || shaderId;
            const type = shaderConfig?.type ? ` (${shaderConfig.type})` : "";
            entries.push(`${label}${type}`);
        }

        return entries;
    }

    private hideViewerValueInspector(viewer: OpenSeadragon.Viewer | undefined | null) {
        if (!viewer) {
            return false;
        }

        const panel = document.getElementById(this.getViewerValueInspectorPanelId(viewer));
        if (panel) {
            panel.style.display = "none";
        }
        delete (viewer as any).__xopatValueInspectorLastClientPoint;
        return !!panel;
    }

    private ensureViewerValueInspectorOverlay(viewer: OpenSeadragon.Viewer | undefined | null) {
        if (!viewer) {
            return undefined;
        }

        const panelId = this.getViewerValueInspectorPanelId(viewer);
        let panel = document.getElementById(panelId);
        if (panel) {
            return panel;
        }

        USER_INTERFACE.addViewerHtml(
            `<div id="${panelId}" style="display:none;position:absolute;left:0;top:0;max-width:320px;pointer-events:none;z-index:30;border:1px solid rgba(0,0,0,.16);border-radius:10px;background:rgba(255,255,255,.95);backdrop-filter:blur(6px);box-shadow:0 12px 30px rgba(0,0,0,.18);color:var(--color-text-primary);padding:10px 12px;font-size:12px;line-height:1.45;"></div>`,
            ViewerInspectorController.VALUE_INSPECTOR_PLUGIN_ID,
            viewer
        );
        return document.getElementById(panelId) || undefined;
    }

    private renderViewerValueInspector(
        viewer: OpenSeadragon.Viewer,
        clientPoint?: { x: number; y: number } | null
    ) {
        const panel = this.ensureViewerValueInspectorOverlay(viewer);
        if (!panel) {
            return false;
        }

        if (!this.getValueInspectorEnabled()) {
            panel.style.display = "none";
            return false;
        }

        if (clientPoint) {
            (viewer as any).__xopatValueInspectorLastClientPoint = clientPoint;
        }

        const effectivePoint = clientPoint || (viewer as any).__xopatValueInspectorLastClientPoint;
        if (!effectivePoint) {
            panel.style.display = "none";
            return false;
        }

        const viewerRect = viewer.container.getBoundingClientRect();
        if (!viewerRect.width || !viewerRect.height) {
            panel.style.display = "none";
            return false;
        }

        const localX = effectivePoint.x - viewerRect.left;
        const localY = effectivePoint.y - viewerRect.top;
        if (localX < 0 || localX > viewerRect.width || localY < 0 || localY > viewerRect.height) {
            panel.style.display = "none";
            return false;
        }

        const image = viewer.scalebar?.getReferencedTiledImage?.() || viewer.world?.getItemAt?.(0);
        const windowPoint = new OpenSeadragon.Point(effectivePoint.x, effectivePoint.y);
        const imagePoint = image?.windowToImageCoordinates?.(windowPoint);
        const viewportPoint = viewer.viewport.windowToViewportCoordinates(windowPoint);
        const visualization = this.getViewerValueInspectorVisualization(viewer);
        const backgroundPixel = this.sampleViewerBackgroundPixel(viewer, effectivePoint);
        const renderedPixel = this.sampleCanvasPixel(
            viewer.drawer?.canvas,
            effectivePoint,
            viewer,
            "__xopatValueInspectorRenderedSampler"
        );
        const shaders = this.getViewerValueInspectorShaderSummary(viewer);
        const activeViewerIndex = this.appContext.activeViewerIndex?.() ?? -1;
        const isActiveViewer = activeViewerIndex === window.VIEWER_MANAGER?.getViewerSlotIndex?.(viewer);

        const na = $.t("inspector.panel.na");
        const lines = [
            `<div style="font-weight:600;margin-bottom:4px;">${this.escapeHtml($.t("inspector.panel.title"))}</div>`,
            `<div><strong>${this.escapeHtml($.t("inspector.panel.image"))}</strong>: ${imagePoint ? `${Math.round(imagePoint.x)}, ${Math.round(imagePoint.y)} px` : na}</div>`,
            `<div><strong>${this.escapeHtml($.t("inspector.panel.viewport"))}</strong>: ${viewportPoint ? `${viewportPoint.x.toFixed(4)}, ${viewportPoint.y.toFixed(4)}` : na}</div>`,
            `<div><strong>${this.escapeHtml($.t("inspector.panel.zoom"))}</strong>: ${viewer.viewport.getZoom(true).toFixed(3)}</div>`,
            `<div><strong>${this.escapeHtml($.t("inspector.panel.background"))}</strong>: ${this.formatPixelValue(backgroundPixel)}</div>`,
            `<div><strong>${this.escapeHtml($.t("inspector.panel.rendered"))}</strong>: ${this.formatPixelValue(renderedPixel)}</div>`
        ];

        if (visualization?.name) {
            lines.push(`<div><strong>${this.escapeHtml($.t("inspector.panel.visualization"))}</strong>: ${this.escapeHtml(visualization.name)}</div>`);
        }

        if (shaders.length > 0) {
            const visibleShaders = shaders.slice(0, 5);
            const more = shaders.length > visibleShaders.length ? $.t("inspector.panel.more", { count: shaders.length - visibleShaders.length }) : "";
            lines.push(`<div><strong>${this.escapeHtml($.t("inspector.panel.shaders"))}</strong>: ${visibleShaders.map(v => this.escapeHtml(v)).join(", ")}${more}</div>`);
        }

        lines.push(`<div><strong>${this.escapeHtml($.t("inspector.panel.viewer"))}</strong>: ${isActiveViewer ? this.escapeHtml($.t("inspector.panel.viewerActive")) : this.escapeHtml($.t("inspector.panel.viewerSecondary"))}</div>`);

        panel.innerHTML = lines.join("");
        panel.style.display = "block";
        panel.style.left = `${Math.min(Math.max(localX + 16, 8), Math.max(viewerRect.width - 328, 8))}px`;
        panel.style.top = `${Math.min(Math.max(localY + 16, 8), Math.max(viewerRect.height - 170, 8))}px`;
        return true;
    }

    private ensureViewerValueInspectorTracking(viewer: OpenSeadragon.Viewer | undefined | null) {
        if (!viewer || (viewer as any).__xopatValueInspectorTracker) {
            return;
        }

        this.ensureViewerValueInspectorOverlay(viewer);

        (viewer as any).__xopatValueInspectorTracker = new OpenSeadragon.MouseTracker({
            element: viewer.container,
            moveHandler: (event: any) => {
                const original = event?.originalEvent as MouseEvent | undefined;
                if (!original) return;

                const point = {
                    x: original.clientX ?? original.x,
                    y: original.clientY ?? original.y,
                };
                const now = Date.now();
                const last = (viewer as any).__xopatValueInspectorLastRun || 0;
                if (now - last < ViewerInspectorController.VALUE_INSPECTOR_THROTTLE_MS) {
                    (viewer as any).__xopatValueInspectorLastClientPoint = point;
                    return;
                }

                (viewer as any).__xopatValueInspectorLastRun = now;
                this.renderViewerValueInspector(viewer, point);
            },
            leaveHandler: () => {
                this.hideViewerValueInspector(viewer);
            }
        });

        viewer.addOnceHandler?.("destroy", () => {
            try {
                (viewer as any).__xopatValueInspectorTracker?.destroy?.();
            } catch (error) {
                console.warn("Value inspector tracker destroy failed.", error);
            }
            delete (viewer as any).__xopatValueInspectorTracker;
            delete (viewer as any).__xopatValueInspectorLastClientPoint;
            delete (viewer as any).__xopatValueInspectorLastRun;
            delete (viewer as any).__xopatValueInspectorRenderedSampler;
        });
    }
}
