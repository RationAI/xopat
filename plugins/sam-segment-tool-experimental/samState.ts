/// <reference path="../../src/types/globals.d.ts" />
/// <reference path="../../src/types/loader.d.ts" />

import { SamController, samControls } from "./samCore";

/**
 * Segment Anything as a custom mode of the deprecated fabric annotation engine
 * (`annotations-fabric`). Used only when that engine is the deployment's engine;
 * the WebGL engine gets `samTool.ts`.
 *
 * Defined on demand: the mode class extends `OSDAnnotations.AnnotationState`,
 * which exists only while the fabric engine is loaded — defining it at file load
 * would throw everywhere else.
 *
 * Multi-viewport safe: it derives the active viewer from `this.context.viewer`
 * (which honours mode locking) and threads it through capture, inference and
 * annotation creation — never touching the global `VIEWER`.
 */
export function defineSegmentAnythingState(OSDAnnotationsRef: any): any {
    if (OSDAnnotationsRef.SegmentAnythingState) return OSDAnnotationsRef.SegmentAnythingState;

    class SegmentAnythingState extends OSDAnnotationsRef.AnnotationState {
        private sam: any;
        private controller: SamController;

        constructor(context: any) {
            super(context, "SAM_SEGMENTATION", "ph-sparkle",
                (window as any).$.t("sam-segment-tool-experimental:tool.title"));
            // No heavy work here — the mode is constructed at registration time,
            // long before the user opts into it. Models load lazily on activation.
            this.sam = (window as any).plugin("sam-segment-tool-experimental").sam;
            this.controller = new SamController(this.sam);
        }

        setFromAuto(): boolean {
            this.context.setCursors("crosshair");
            this.controller.ensureReady(this.context.viewer);
            return true;
        }

        setToAuto(temporary: boolean): boolean {
            if (temporary) return false;
            this.context.setCursors("auto");
            return true;
        }

        customControls(): Node {
            return samControls(this.sam);
        }

        handleClickUp(_o: MouseEvent, point: any, isLeftClick: boolean): boolean {
            if (!isLeftClick || this.controller.processing) return false;
            // Ignore drags/pans — a genuine "click to segment" is a short press.
            if (Date.now() - this.context.cursor.mouseTime > 300) return false;
            // Capture the viewer now so a focus change mid-inference cannot redirect
            // the resulting annotation to a different viewport.
            const viewer = this.context.viewer;
            if (!this.controller.usable(viewer)) return false;
            if (!this.context.presets.getActivePreset(isLeftClick)) {
                this.abortClick(isLeftClick, true);
                return false;
            }
            const visualProps = this.context.presets.getAnnotationOptions(isLeftClick);
            // The fabric canvas speaks the reference image's own pixels; SAM speaks the
            // slide's global ones. Translate through that image's region frame both ways.
            const frames = viewer.regionFrames;
            const ref = viewer.scalebar?.getReferencedTiledImage?.() || viewer.world?.getItemAt?.(0);
            const frame = frames?.list?.().find((f: any) => f.tiledImage === ref) ?? frames?.list?.()[0];
            if (!frame) return false;
            return this.controller.segment(viewer, frames.toGlobal(frame, point), polygon => {
                const factory = this.context.getAnnotationObjectFactory("polygon");
                const local = polygon.map((p: any) => frames.toLocal(frame, p));
                this.context.getFabric(viewer).addAnnotation(factory.create(local, visualProps));
            });
        }
    }

    OSDAnnotationsRef.SegmentAnythingState = SegmentAnythingState;
    return SegmentAnythingState;
}
