import type {ScriptApiMetadata, AllowedScriptApiManifest, StoredResultSlice} from "./abstract-types";
import type {ApplicationScriptApi, GlobalContextInfo, ViewerContextId, ScriptProjectInfo} from "./app-api.scripts";

import {XOpatScriptingApi} from "./abstract-api";
import {fetchDtsCached} from "./dts-fetch";
import { ViewerSelectionState } from "../app/viewer-selection-state";

export class XOpatApplicationScriptApi extends XOpatScriptingApi implements ApplicationScriptApi {
    static ScriptApiMetadata: ScriptApiMetadata<XOpatApplicationScriptApi> = {
        dtypesSource: {
            kind: "resolve",
            value: () => fetchDtsCached(APPLICATION_CONTEXT.url + "src/classes/scripting/app-api.scripts.d.ts")
        },
        assistant: {
            // Small and used constantly: documenting it in full avoids a failed-call round trip.
            promptTier: "full",
            examples: [
                "To inspect viewer contexts: `const contexts = await application.getGlobalInfo(); return contexts.map(c => ({ contextId: c.contextId, imageName: c.imageName }));`",
                "To select a context before viewer calls: `await application.setActiveViewer(contextId); const metadata = await viewer.getMetadata(); return { contextId, metadata };`",
            ],
            guidance: "Check `virtualization` before describing a viewer: an `overlaid` viewer shows ONE slide cut into several shifted/rotated regions laid out together, not the slide as scanned, and a `sidebyside` viewer shows a single region of a split slide.",
        },
    };

    constructor(namespace: string) {
        super(namespace, "Application Interface", "Manage viewer contexts and application-level metadata for the current script context.");
    }

    getContextCount(): number {
        return VIEWER_MANAGER?.viewers?.length || 0;
    }

    getGlobalInfo(): GlobalContextInfo[] {
        const viewers = VIEWER_MANAGER?.viewers || [];
        const config = APPLICATION_CONTEXT?.config;

        // Viewer ids/names may be aliased for this context (e.g. chat → LLM sees opaque
        // handles). Identity when no alias installed. `present` maps a real id → handle.
        const present = (id: string | null | undefined): string | null =>
            id != null ? this.scriptingContext.toPresentedViewerId?.(id) ?? id : null;

        // Visualization names are operator/author-authored free text, the same class of value
        // as a background name — so a consumer that masks names must not receive them either.
        // Probe the alias rather than duplicate its policy: a resolver that masks names answers
        // a nameless query with a handle, one that does not answers with null (and so does the
        // identity default). Nulling rather than substituting the handle, because a
        // visualization called `viewer-1` would be a worse answer than no name at all.
        const namesAreMasked = viewers.length > 0 &&
            this.scriptingContext.presentViewerName?.(viewers[0].uniqueId, null) != null;
        const presentAuthoredName = (name: string | null | undefined): string | null =>
            namesAreMasked ? null : (name ?? null);

        // The viewer subsequent `viewer.*` calls of THIS script context act on, and the pane the
        // user has focused. Unbound contexts resolve to the focused pane, so both may coincide.
        let scriptTarget: OpenSeadragon.Viewer | null = null;
        try {
            scriptTarget = this.activeViewer;
        } catch (e) {
            scriptTarget = null;
        }
        const focusedViewer = (VIEWER_MANAGER as any)?.active ?? null;

        return viewers.map((viewer: OpenSeadragon.Viewer) => {
            const realContextId = viewer.uniqueId;
            const contextId = present(realContextId) as string;

            const firstItem =
                viewer.scalebar?.getReferencedTiledImage?.() ||
                (viewer.world && viewer.world.getItemCount() > 0
                    ? viewer.world.getItemAt(0)
                    : null);

            const bgConfig = firstItem?.getConfig?.("background");

            // Only the explicit operator-set name is used here. Filenames are
            // identifying (they routinely embed patient ids / case numbers), so
            // when no explicit name is set we fall back to the neutral contextId.
            // The raw path / filename lives in the isolated `patient` namespace
            // (patient.getSlidePaths()), never here.
            // `presentViewerName` lets an aliasing consumer (chat/full mode) mask even the
            // operator name to the handle; identity otherwise.
            const rawImageName =
                (typeof bgConfig?.name === "string" && bgConfig.name) ? bgConfig.name : contextId;
            const imageName =
                this.scriptingContext.presentViewerName?.(realContextId, rawImageName) ?? rawImageName;

            const activeVizIndex =
                ViewerSelectionState.getViewerVisualizationIndex(
                    viewer,
                    APPLICATION_CONTEXT
                ) ?? null;
            const activeViz =
                activeVizIndex != null ? config?.visualizations?.[activeVizIndex] : null;

            const worldItems = [];
            const itemCount = viewer.world?.getItemCount?.() ?? 0;

            for (let i = 0; i < itemCount; i++) {
                const item = viewer.world.getItemAt(i);
                const itemBg = item?.getConfig?.("background");
                const itemViz = item?.getConfig?.("visualization");

                let itemDataRef: number | null = null;
                let kind: "background" | "visualization" | "unknown" = "unknown";

                if (itemBg) {
                    kind = "background";
                    itemDataRef = typeof itemBg.dataReference === "number" ? itemBg.dataReference : null;
                } else if (itemViz) {
                    kind = "visualization";
                }

                worldItems.push({
                    worldIndex: i,
                    kind,
                    dataReference: itemDataRef,
                    backgroundId: present(itemBg?.id ?? null),
                    visualizationName: presentAuthoredName(itemViz?.name),
                });
            }

            // Raw paths (serverPath / dataPath), the filename, and sessionName are
            // identifying and deliberately omitted here — they live in the isolated
            // `patient` namespace (patient.getSlidePaths()).
            return {
                contextId,
                imageName,
                background: bgConfig ? {
                    id: present(bgConfig.id ?? null),
                    name: this.scriptingContext.presentViewerName?.(realContextId, bgConfig.name ?? null)
                        ?? (bgConfig.name ?? null),
                    dataReference: typeof bgConfig.dataReference === "number" ? bgConfig.dataReference : null,
                } : null,
                visualization: activeViz ? {
                    index: activeVizIndex,
                    name: presentAuthoredName(activeViz.name),
                    shaders: activeViz.shaders || {},
                } : null,
                active: viewer === scriptTarget,
                focused: viewer === focusedViewer,
                virtualization: this.describeVirtualization(bgConfig, presentAuthoredName),
                worldItems,
            };
        });
    }

    /**
     * Describe the virtual split a viewer shows, or null for an ordinary slide.
     * OVERLAID: the viewer's background is the split parent and every region renders in it.
     * SIDE-BY-SIDE: the viewer's background is one child region of the parent.
     * Region geometry is normalized (fractions of the parent slide) and carries no identity;
     * region ids are author free text and go through the same name masking as other names.
     */
    protected describeVirtualization(
        bgConfig: any,
        presentAuthoredName: (name: string | null | undefined) => string | null
    ): GlobalContextInfo["virtualization"] {
        if (!bgConfig) return null;
        const backgrounds: any[] = Array.isArray(APPLICATION_CONTEXT?.config?.background)
            ? APPLICATION_CONTEXT.config.background
            : [];
        const parent = typeof bgConfig.virtualOf === "string"
            ? backgrounds.find(b => b && b.id === bgConfig.virtualOf && !b.virtualOf)
            : bgConfig;
        const regions: any[] = Array.isArray(parent?.virtualization?.regions) ? parent.virtualization.regions : [];
        if (!regions.length) return null;

        const describe = (r: any, index: number) => ({
            index,
            id: presentAuthoredName(typeof r?.id === "string" ? r.id : null),
            region: { x: r.region.x, y: r.region.y, w: r.region.w, h: r.region.h },
            transform: {
                dx: Number(r.transform?.dx) || 0,
                dy: Number(r.transform?.dy) || 0,
                rotation: Number(r.transform?.rotation) || 0,
                flip: !!r.transform?.flip,
            },
        });
        const valid = regions
            .map((r, index) => ({ r, index }))
            .filter(({ r }) => r && r.region && r.transform);

        if (bgConfig === parent) {
            if (parent.virtualizationMode !== "overlaid") return null;
            return {
                mode: "overlaid",
                regionCount: valid.length,
                regions: valid.map(({ r, index }) => describe(r, index)),
            };
        }

        // A child shows exactly one region: match its crop rectangle against the parent's list.
        const cc = bgConfig.croppingContext?.region;
        const own = valid.find(({ r }) => cc && r.region.x === cc.x && r.region.y === cc.y
            && r.region.w === cc.w && r.region.h === cc.h);
        return {
            mode: "sidebyside",
            regionCount: valid.length,
            regions: own ? [describe(own.r, own.index)] : [],
        };
    }

    setActiveViewer(contextId: ViewerContextId): void {
        // The model may pass an opaque handle; translate handle → real id before matching,
        // and store the real id internally (identity when no alias is installed).
        const realId = this.scriptingContext.toInternalViewerId?.(contextId) ?? contextId;
        const viewer = (VIEWER_MANAGER?.viewers || []).find(
            (v: OpenSeadragon.Viewer) => v.uniqueId === realId
        );

        if (!viewer) {
            // Echo the id the caller gave (the handle) so the model can self-correct.
            throw new Error(`Unknown contextId '${contextId}'.`);
        }

        this.scriptingContext.setActiveViewerContextId(realId);
    }

    getProjectInfo(): ScriptProjectInfo {
        return { };
    }

    describeScriptingApi(namespace?: string): AllowedScriptApiManifest {
        const manager = APPLICATION_CONTEXT?.Scripting;
        if (!manager?.getAllowedApiManifest) return { namespaces: [] };
        return manager.getAllowedApiManifest(namespace ? [namespace] : undefined) || { namespaces: [] };
    }

    readScriptResult(
        handle: string,
        options?: { path?: string; offset?: number; maxChars?: number }
    ): StoredResultSlice {
        const read = this.scriptingContext.readStoredResult?.bind(this.scriptingContext);
        if (!read) {
            throw new Error("Stored results are not available in this scripting context.");
        }
        const result = read(handle, options);
        if (!result) {
            throw new Error(`Unknown result handle '${handle}'. Handles are session-scoped and may have been evicted.`);
        }
        return result;
    }
}
