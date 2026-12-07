/// <reference path="../../src/types/globals.d.ts" />

import { SamController, samControls } from "./samCore";

/**
 * Segment Anything as a tool of the WebGL annotation engine: a click segments
 * the feature under it and adds the outline as a polygon of the active class
 * (the class bound to the button that clicked). The slide stays put while the
 * tool is active (wheel still zooms), as for every drawing tool.
 *
 * Registered with `gl.registerTool`; the annotations toolbar shows it and its
 * options on its own. Returns the function that unregisters it.
 */
export function registerSamTool(gl: any, sam: any): () => void {
    const Base = gl.constructor.Tool;
    const POLYGON = gl.constructor.Shape.POLYGON;
    const controller = new SamController(sam);

    class SegmentAnythingTool extends Base {
        id = "sam-segmentation";
        secondaryGesture = "preset";

        get busy(): boolean {
            return controller.processing;
        }

        // `cursor` is the base default ("crosshair").
        onActivate(): boolean {
            // Lazy: clicks before the model is ready are answered with a notice.
            controller.ensureReady(this.host.viewer);
            return true;
        }

        onClick(p: { x: number; y: number }): boolean {
            const host = this.host;
            const viewer = host.viewer;
            if (controller.processing || !controller.usable(viewer)) return true;
            // Capture the class now: a different class picked mid-inference must
            // not change what this click produces.
            const presetId = host.activePresetId(host.button);
            return controller.segment(viewer, p, polygon => {
                host.create({ type: POLYGON, rings: [polygon.flatMap(pt => [pt.x, pt.y])] }, { presetId });
            });
        }
    }

    return gl.registerTool({
        id: "sam-segmentation",
        icon: "ph-sparkle",
        titleKey: "sam-segment-tool-experimental:tool.title",
        hintKey: "sam-segment-tool-experimental:modeOptions.hint",
        order: 70,
        create: (host: any) => new SegmentAnythingTool(host),
        controls: () => samControls(sam),
    });
}
