/**
 * The scripting API over an OVERLAID virtual split.
 *
 * An overlaid viewer opens one full stack (background + visualization) per region, each
 * cropped to its region and placed by its transform. The assistant, asked to "describe the
 * scene", was told the viewer could not be rendered ("No background layer is available to
 * render."), that the heatmap it was looking at was not loaded, that a calibrated slide had no
 * µm/px, and nothing about the split at all — so it described two copies of the same slide.
 *
 * Pinned here: background layers are found by role (the region stacks interleave them with
 * visualization layers and re-namespace their ids), data rows resolve through what the
 * pipeline actually opened, the split is described, and calibration comes from the scalebar.
 */
import { test, expect } from "@xopat/test-harness";

globalThis.window = globalThis.window ?? globalThis;
globalThis.window.$ = globalThis.window.$ ?? { t: (key) => String(key).split(".").pop() };
globalThis.$ = globalThis.window.$;
globalThis.window.OpenSeadragon = globalThis.window.OpenSeadragon ?? globalThis.OpenSeadragon ?? {
    converter: { copyings: {}, destructors: {} },
    TileSource: class { constructor(options) { Object.assign(this, options || {}); } },
};
globalThis.OpenSeadragon = globalThis.window.OpenSeadragon;

const REGIONS = [
    { id: "r0", region: { x: 0.1, y: 0.1, w: 0.4, h: 0.2 }, transform: { dx: 0.1, dy: 0, rotation: 26, flip: false } },
    { id: "r1", region: { x: 0.5, y: 0.5, w: 0.3, h: 0.2 }, transform: { dx: 0.6, dy: -0.1, rotation: -70, flip: false } },
];

/**
 * The session from the report after `expandVirtualBackgrounds`: the parent (data 0), a plain
 * viewer of the same slide, and one child per region whose synthetic data entries are 2 and 3.
 * The overlaid viewer's world: [r0 slide, r0 heatmap, r1 slide, r1 heatmap].
 */
function install() {
    const parent = {
        id: "slide", dataReference: 0, visualizationIndex: 0, microns: 0.5,
        virtualizationMode: "overlaid",
        virtualization: { detectorId: "manual", regions: REGIONS },
    };
    const children = REGIONS.map((r, i) => ({
        id: `slide__${r.id}`, virtualOf: "slide", visualizationIndex: 0, dataReference: 2 + i,
        croppingContext: { region: r.region, transform: r.transform },
    }));
    const background = [parent, { id: "plain", dataReference: 0, visualizationIndex: 0 }, ...children];
    const data = [
        "tiff/slide.tif", "tiff/explainability.tif",
        ...REGIONS.map((r) => ({ dataID: "tiff/slide.tif", protocol: "virtual-region",
            croppingContext: { region: r.region, transform: r.transform } })),
    ];

    const croppedSource = (w, h) => ({
        getParentId: () => "tiff/slide.tif",
        getParentDimensions: () => ({ x: 1000, y: 2000 }),
        getMetadata: () => ({}),
        _size: { x: w, y: h },
    });
    const item = (kind, source) => ({
        source,
        getConfig: (k) => (k === "background" && kind === "background" ? parent : undefined),
        getContentSize: () => source._size,
    });
    const world = [
        item("background", croppedSource(400, 400)),
        item("visualization", croppedSource(40, 40)),
        item("background", croppedSource(300, 400)),
        item("visualization", croppedSource(30, 40)),
    ];

    // Renderer ids: per-viewer namespace, then per-region namespace, interleaved per stack.
    const order = ["v1_rslider0_slide__r0", "v1_rslider0_h", "v1_rslider1_slide__r1", "v1_rslider1_h"];
    // Live renderer configs carry the world indices they draw in `tiledImages`.
    const configs = Object.fromEntries(order.map((id, i) => [id, {
        id, type: id.endsWith("_h") ? "heatmap" : "identity", tiledImages: [i],
    }]));
    const overlaid = {
        id: 1,
        uniqueId: "overlaid",
        __shaderNamespace: "v1_",
        __backgroundShaderIds: new Set([order[0], order[2]]),
        __dataToWorldIndex: [[2, 0], [1, 1], [3, 2], [1, 3]],
        world: { getItemCount: () => world.length, getItemAt: (i) => world[i] },
        drawer: { renderer: {
            getShaderLayerOrder: () => order,
            getShaderLayerConfig: (id) => configs[id],
        } },
        scalebar: { pixelsPerMeter: 2e6, pixelsPerMeterX: 2e6, pixelsPerMeterY: 2e6,
            getReferencedTiledImage: () => world[0] },
    };
    const plain = { uniqueId: "plain", world: { getItemCount: () => 0 }, scalebar: {} };
    const viewers = [overlaid, plain];

    globalThis.APPLICATION_CONTEXT = globalThis.window.APPLICATION_CONTEXT = {
        url: "http://localhost/",
        config: { data, background, visualizations: [{ name: "Heatmap", shaders: { h: { type: "heatmap", dataReferences: [1] } } }] },
        getOption: (key, def) => (key === "activeBackgroundIndex" ? [0, 1] : def),
    };
    globalThis.VIEWER_MANAGER = globalThis.window.VIEWER_MANAGER = {
        viewers,
        active: plain,
        getViewerSlotIndex: (viewer) => viewers.indexOf(viewer),
    };
    return { overlaid, plain, order, world };
}
install();

const { ViewerInspectorController } = await import("../../../src/classes/app/viewer-inspector-controller.ts");
// The real role lookup, without constructing the whole inspector.
const getBackgroundShaderIds = (viewer) =>
    ViewerInspectorController.prototype.getBackgroundShaderIds.call({ getViewerInspectorShaderSplitIndex: () => 1 }, viewer);
globalThis.UTILITIES = globalThis.window.UTILITIES = { ...(globalThis.UTILITIES || {}), getBackgroundShaderIds };

const { XOpatVisualizationScriptApi } = await import("../../../src/classes/scripting/visualization-api.ts");
const { XOpatApplicationScriptApi } = await import("../../../src/classes/scripting/app-api.ts");
const { XOpatViewerScriptApi } = await import("../../../src/classes/scripting/viewer-api.ts");

const context = (viewerId) => ({
    scriptingContext: {
        id: "test-context",
        getActiveViewerContextId: () => viewerId,
        setActiveViewerContextId() {},
        isConsentDialogBypassed: () => true,
        setBypassConsentDialog() {},
        mayExposeSensitiveData: () => true,
    },
});
const bind = (Api, ns, viewerId) => new Api(ns).bindInvocationContext(context(viewerId));

test("background layers are found by role in an interleaved, region-namespaced stack @unit", () => {
    const { overlaid, order } = install();
    expect(getBackgroundShaderIds(overlaid)).toEqual([order[0], order[2]]);

    const viz = bind(XOpatVisualizationScriptApi, "visualization", "overlaid");
    expect(Object.keys(viz.harvestBackgroundConfiguration(overlaid))).toEqual([order[0], order[2]]);
    expect(Object.keys(viz.harvestLayerConfiguration(overlaid, "visualization"))).toEqual([order[1], order[3]]);
});

test("a capture waits on every image its layers draw, and only those @unit", async () => {
    const { overlaid, world } = install();
    const viz = bind(XOpatVisualizationScriptApi, "visualization", "overlaid");

    // Both regions' backgrounds, never the heatmaps the background pass does not draw.
    expect(viz.worldIndicesOfConfiguration(viz.harvestBackgroundConfiguration(overlaid))).toEqual([0, 2]);
    expect(viz.worldIndicesOfConfiguration(viz.harvestLayerConfiguration(overlaid, "visualization"))).toEqual([1, 3]);

    const passes = [];
    viz.getCurrentStandaloneDrawer = () => ({
        extract: async (options) => {
            passes.push(options);
            return { data: {}, fullyLoaded: true, stalled: false };
        },
    });
    viz.runSerializedRegionTask = (_viewer, task) => task();
    viz.cropAndScaleCanvas = (canvas) => canvas;

    await viz.extractBackgroundCanvas();
    expect(passes[0].waitImages).toEqual([world[0], world[2]]);
});

test("without a recorded role the positional split is the fallback @unit", () => {
    const { overlaid, order } = install();
    delete overlaid.__backgroundShaderIds;
    expect(getBackgroundShaderIds(overlaid)).toEqual([order[0]]);
});

test("describeData resolves overlays and folds region entries into their parent @unit", () => {
    install();
    const rows = bind(XOpatVisualizationScriptApi, "visualization", "overlaid").describeData();

    const [slide, heatmap, r0, r1] = rows;
    expect(slide.role).toBe("background");
    expect(slide.loaded).toBe(true);
    expect(slide.worldIndices).toEqual([0, 2]);
    expect([slide.width, slide.height]).toEqual([1000, 2000]);

    // The heatmap is drawn once per region.
    expect(heatmap.role).toBe("overlay");
    expect(heatmap.loaded).toBe(true);
    expect(heatmap.worldIndices).toEqual([1, 3]);

    expect(r0).toMatchObject({ role: "region", regionOf: 0, regionIndex: 0, inActiveViewer: true, worldIndices: [0] });
    expect(r1).toMatchObject({ role: "region", regionOf: 0, regionIndex: 1, inActiveViewer: true, worldIndices: [2] });
    expect([r0.width, r0.height]).toEqual([400, 400]);
});

test("getGlobalInfo describes the split and which pane is targeted and focused @unit", () => {
    install();
    const info = bind(XOpatApplicationScriptApi, "application", "overlaid").getGlobalInfo();
    const [overlaid, plain] = info;

    expect(overlaid.active).toBe(true);
    expect(overlaid.focused).toBe(false);
    expect(plain.active).toBe(false);
    expect(plain.focused).toBe(true);

    expect(overlaid.virtualization.mode).toBe("overlaid");
    expect(overlaid.virtualization.regionCount).toBe(2);
    expect(overlaid.virtualization.regions[1]).toEqual({
        index: 1, id: "r1",
        region: { x: 0.5, y: 0.5, w: 0.3, h: 0.2 },
        transform: { dx: 0.6, dy: -0.1, rotation: -70, flip: false },
    });
    expect(plain.virtualization).toBe(null);
});

test("getMetadata reads calibration from the scalebar @unit", () => {
    install();
    const overlaidMeta = bind(XOpatViewerScriptApi, "viewer", "overlaid").getMetadata();
    expect(overlaidMeta.micronsPerPixelX).toBeCloseTo(0.5);
    expect(overlaidMeta.micronsPerPixelY).toBeCloseTo(0.5);
    expect([overlaidMeta.width, overlaidMeta.height]).toEqual([1000, 2000]);
});
