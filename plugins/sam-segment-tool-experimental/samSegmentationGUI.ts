/// <reference path="../../src/types/globals.d.ts" />
/// <reference path="../../src/types/loader.d.ts" />

import { SAMInference } from "./samInference";
import { defineSegmentAnythingState } from "./samState";
import { registerSamTool } from "./samTool";

/**
 * Host plugin for the Segment Anything annotation tool.
 *
 * It owns the SAM inference engine (composition) and registers the SAM tool
 * with whichever annotation engine the deployment runs: a tool of the WebGL
 * engine (`annotations`), or a custom mode of the deprecated fabric engine.
 * Either annotations toolbar discovers it and renders its button + options, so
 * there is no toolbar/DOM code here. Shared viewport capture + mask→polygon
 * tracing live in the pathology-foundation module, which SAM delegates to and
 * also registers a local segmentation driver with.
 *
 * @class SAMSegmentationPlugin
 * @extends XOpatPlugin
 */
class SAMSegmentationPlugin extends (XOpatPlugin as any) {
    // Public: the tool resolves the engine via
    // `plugin('sam-segment-tool-experimental').sam`.
    sam: any;

    constructor(id: string) {
        super(id);
    }

    async pluginReady(): Promise<void> {
        // The tool's labels live in this plugin's bundle; register it before the
        // tool (and so its options) can be reached.
        await this.loadLocale();

        // Build the inference engine before registering the tool/driver — both
        // read it back via `plugin('sam-segment-tool-experimental').sam`.
        this.sam = new SAMInference(this);

        if (!this._registerTool()) {
            APPLICATION_CONTEXT.log("plugin.sam-segment-tool-experimental").error("no annotation engine available.");
            return;
        }

        // Expose in-browser SAM as a local driver implementing the `segment`
        // feature, so an agent can request a prompt/point-driven mask offline.
        // SAM is point-prompted; the foundation passes a seed point (defaulting
        // to the view centre when the caller gives none).
        this._registerPathologyDriver();
    }

    /** Register with the deployment's annotation engine. False when there is none. */
    private _registerTool(): boolean {
        const w = window as any;
        const gl = ["annotations", "annotations-gl"].map(id => w.singletonModule?.(id))
            .find((m: any) => m && typeof m.layerFor === "function" && m.active !== false);
        if (gl) {
            if (!gl.tools?.get?.("sam-segmentation")) registerSamTool(gl, this.sam);
            return true;
        }
        const fabric = w.OSDAnnotations?.engine === "fabric" ? w.OSDAnnotations : undefined;
        const context = fabric?.instance?.();
        if (!context) return false;
        // The fabric toolbar hosts the mode; without it there is no way to activate it.
        // Its id is `gui_annotations_fabric` (`gui_annotations` before the engine rename).
        const useMode = () => {
            if (!context.Modes["SAM_SEGMENTATION"]) {
                context.setCustomModeUsed("SAM_SEGMENTATION", defineSegmentAnythingState(fabric));
            }
        };
        this.integrateWithPlugin("gui_annotations_fabric", useMode);
        this.integrateWithPlugin("gui_annotations", useMode);
        return true;
    }

    private _registerPathologyDriver(): void {
        const pathology = (window as any).singletonModule?.("pathology-foundation");
        if (!pathology?.registerDriver) return;

        const sam = this.sam;
        pathology.registerDriver({
            id: "sam-local",
            label: "Segment Anything (in-browser)",
            local: true,
            features: {
                "segment": async (input: any) => {
                    if (sam.selectedComputationDevice === "Client") {
                        await sam.loadSelectedModel();
                    } else {
                        await sam.probeServer(sam.selectedComputationDevice);
                    }
                    // The foundation supplies background pixels + a lazy PNG blob and,
                    // when the caller gave one, a seed point already in render pixels;
                    // otherwise segment the view centre.
                    const click = input.point || { x: Math.round(input.width / 2), y: Math.round(input.height / 2) };
                    const blob = await input.toBlob();
                    return await sam.runInference(blob, click);
                },
            },
        });
    }
}

addPlugin("sam-segment-tool-experimental", SAMSegmentationPlugin as any);

export {};
