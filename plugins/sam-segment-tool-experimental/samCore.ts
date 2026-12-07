/// <reference path="../../src/types/globals.d.ts" />
/// <reference path="../../src/types/loader.d.ts" />

/**
 * Engine-independent half of the Segment Anything tool: lazy model / server
 * readiness and "segment the feature under an image point → polygon".
 *
 * The two annotation engines drive it through their own extension points — the
 * WebGL engine through a registered tool (`samTool.ts`), the deprecated fabric
 * engine through a custom mode (`samState.ts`) — and each adds the polygon in
 * its own way. Multi-viewport safe: the viewer is always passed in, never read
 * from the global `VIEWER`.
 */

const OSDLib: any = (window as any).OpenSeadragon;
const PLUGIN_ID = "sam-segment-tool-experimental";

export type SamPoint = { x: number; y: number };

const t = (key: string, opts?: Record<string, unknown>): string => (window as any).$.t(`${PLUGIN_ID}:${key}`, opts);

export class SamController {
    private _ready = false;
    private _initPromise: Promise<void> | null = null;
    private _processing = false;

    /** The plugin-owned inference engine (`plugin(...).sam`). */
    constructor(private readonly sam: any) {}

    get processing(): boolean {
        return this._processing;
    }

    /** Lazily load servers + models the first time the tool is entered. */
    ensureReady(viewer: any): Promise<void> {
        if (this._ready) return Promise.resolve();
        if (this._initPromise) return this._initPromise;

        USER_INTERFACE.Loading.show(true);
        USER_INTERFACE.Loading.text(t("messages.loadingModels"));

        this._initPromise = (async () => {
            try {
                if (this.sam.selectedComputationDevice === "Client") {
                    // In-browser inference: load only the selected model.
                    await this.sam.loadSelectedModel();
                } else {
                    // Server inference: just confirm the chosen server is up.
                    await this.sam.probeServer(this.sam.selectedComputationDevice);
                }
                this._ready = true;
            } catch (error: any) {
                viewer?.raiseEvent?.("error-user", {
                    originType: "plugin", originId: PLUGIN_ID, code: "E_SAM_INIT",
                    message: t("messages.initFailed", { error: error?.message || String(error) }),
                });
            } finally {
                USER_INTERFACE.Loading.show(false);
                this._initPromise = null;
            }
        })();
        return this._initPromise;
    }

    /**
     * Is the chosen device usable right now (a loaded client model, or a
     * reachable GPU server)? Derived from live state so switching device
     * mid-session is honoured; when not, says why and restarts initialization.
     */
    usable(viewer: any): boolean {
        const device = this.sam.selectedComputationDevice;
        const ok = device === "Client"
            ? this.sam.isModelLoaded(this.sam.selectedModel)
            : this.sam.isServerAvailable(device);
        if (ok) return true;
        viewer?.raiseEvent?.("warn-user", {
            originType: "plugin", originId: PLUGIN_ID, code: "W_SAM_NOT_READY",
            message: device === "Client" ? t("messages.notReadyClient") : t("messages.notReadyServer", { device }),
        });
        this._ready = false;
        this.ensureReady(viewer);
        return false;
    }

    /**
     * Segment the feature at `point` and hand the resulting polygon to `commit`.
     * One segmentation at a time. Both are in the slide's GLOBAL pixels — what
     * annotations-gl stores — placed on the canvas through the core's region
     * frames (`viewer.regionFrames`), so a split slide works like an un-split one.
     */
    segment(viewer: any, point: SamPoint, commit: (polygon: SamPoint[]) => void): boolean {
        if (this._processing) return false;
        this._processing = true;
        USER_INTERFACE.Loading.show(true);
        USER_INTERFACE.Loading.text(t("messages.waiting"));
        this.sam.raiseSegmentationStarted();
        // Defer so the loading overlay paints before the heavy work begins.
        setTimeout(() => this._run(viewer, point, commit), 0);
        return true;
    }

    private async _run(viewer: any, point: SamPoint, commit: (polygon: SamPoint[]) => void): Promise<void> {
        try {
            const ref = viewer.scalebar?.getReferencedTiledImage?.() || viewer.world.getItemAt(0);
            if (!ref) return;
            const ratio = OSDLib.pixelDensityRatio;
            const capture = await this.sam.captureViewportImage(viewer);
            if (!capture) return;
            // Click position in the screenshot's device-pixel space: global image px →
            // CSS viewer-element pixels (through the region holding it) → device pixels.
            const el = viewer.regionFrames?.globalToScreen?.(point);
            if (!el) return;
            const result = await this.sam.runInference(capture.blob, { x: el.x * ratio, y: el.y * ratio });
            if (!result) return;
            const polygon = this.sam.maskToPolygon(result, ref, capture.width, capture.height, ratio, viewer);
            if (polygon && polygon.length >= 3) commit(polygon);
        } catch (error: any) {
            console.error("SAM: error during segmentation:", error);
            viewer?.raiseEvent?.("error-user", {
                originType: "plugin", originId: PLUGIN_ID, code: "E_SAM_SEGMENT",
                message: t("messages.segmentFailed", { error: error?.message || String(error) }),
            });
        } finally {
            this._processing = false;
            USER_INTERFACE.Loading.show(false);
            this.sam.raiseSegmentationFinished();
        }
    }
}

/**
 * The model + computation-device pickers shown while the tool is active
 * (both engines render it under their toolbar).
 */
export function samControls(sam: any): Node {
    const { div, label, p } = (globalThis as any).van.tags;
    const UIRef: any = (globalThis as any).UI;
    const select = (id: string, selected: string, onPick: (value: string) => void, options: any[]) =>
        new UIRef.Select({
            id, selected,
            onchange: function (this: HTMLSelectElement) { onPick(this.value); },
            extraProperties: { style: "width:100%; margin:0;" },
        }, ...options).create();

    const models = Object.entries(sam.ALLOWED_MODELS || {})
        .map(([hfName, shortName]) => ({ value: hfName, text: String(shortName) }));
    const devices = ["Client", ...Object.keys(sam.GPU_SERVERS || {})]
        .map(device => ({ value: device, text: device === "Client" ? t("modeOptions.deviceClient") : device }));

    // The mode-options panel sizes itself with `w-80`, which the purged Tailwind
    // build drops — so size this content explicitly with inline styles.
    const row = "display:flex;flex-direction:column;gap:0.25rem;";
    const caption = "text-xs font-medium opacity-70";
    return div(
        { style: "display:flex;flex-direction:column;gap:0.75rem;width:16rem;max-width:100%;padding:0.25rem;" },
        div({ style: row },
            label({ class: caption, for: "sam-model-dropdown" }, t("modeOptions.model")),
            select("sam-model-dropdown", sam.selectedModel, v => sam.setModel(v), models)),
        div({ style: row },
            label({ class: caption, for: "sam-computation-dropdown" }, t("modeOptions.computation")),
            select("sam-computation-dropdown", sam.selectedComputationDevice,
                v => sam.setComputationDevice(v), devices)),
        p({ class: "text-xs opacity-60", style: "margin:0;" }, t("modeOptions.hint")),
    );
}
