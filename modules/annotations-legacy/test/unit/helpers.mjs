/**
 * Test bench of the legacy-API layer: a real headless WebGL annotation layer
 * (no GL context, a stub document) behind a stand-in of the engine module, and
 * the shim bundled from source. Tests may import across element boundaries;
 * runtime code may not.
 */
import { stubDocument } from "@xopat/test-harness";
import { fromRoot } from "@xopat/test-harness/paths";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const esbuild = require("esbuild");

/** The WebGL engine's sources: `modules/annotations` after the engine rename, `modules/annotations-gl` before. */
export const GL_SRC = existsSync(path.join(fromRoot(), "modules", "annotations", "src", "layer.ts"))
    ? path.join(fromRoot(), "modules", "annotations", "src")
    : path.join(fromRoot(), "modules", "annotations-gl", "src");
const SHIM_SRC = path.join(fromRoot(), "modules", "annotations-legacy", "src");

const tmp = mkdtempSync(path.join(tmpdir(), "xopat-legacy-"));
export const cleanup = () => rmSync(tmp, { recursive: true, force: true });

async function bundle(name, dir, contents) {
    const outfile = path.join(tmp, `${name}.mjs`);
    await esbuild.build({
        stdin: { contents, resolveDir: dir, loader: "ts", sourcefile: `${name}.ts` },
        outfile, bundle: true, platform: "neutral", format: "esm", logLevel: "silent",
    });
    return import(pathToFileURL(outfile).href);
}

globalThis.requestAnimationFrame = fn => setTimeout(fn, 0);
globalThis.cancelAnimationFrame = id => clearTimeout(id);

/** One bundle, so the engine's page-wide registries (kinds, props, ids) are shared. */
export const G = await bundle("gl", GL_SRC, `
    export {GLAnnotationLayer} from "./layer";
    export {PresetRegistry} from "./presets";
    export {LabelProviders} from "./labels";
    export {PillSlots} from "./pill";
    export {ToolRegistry} from "./tool-registry";
    export {BUILTIN_TOOLS, Tool, CreateTool, PathTool, DragShapeTool} from "./tools";
    export {StyleRegistry} from "./styles";
    export {GuardRegistry} from "./guards";
    export {PROPS} from "./props";
    export {KINDS} from "./kinds";
    export {Shape, SHAPE_FACTORY_ID, FACTORY_ID_SHAPE} from "./types";
    export * as geometry from "./geometry";
    export {traceMask, maskToRings} from "./brush";
    export * as fabricCompat from "./fabric-compat";
    export {encodeNativeObject, decodeNativeItem, decodeNative, nativeModelOf} from "./formats/native";
    export {factoryShim} from "./formats/native-bridge";
`);

/** Stand-ins of the loader's globals the shim's module class extends. */
class StubSingleton {
    static instance() {
        if (!Object.prototype.hasOwnProperty.call(this, "__self") || !this.__self) this.__self = new this();
        return this.__self;
    }
    static instantiated() { return !!this.__self; }
    getStaticMeta(_k, d) { return d; }
}
globalThis.XOpatModuleSingleton = StubSingleton;
globalThis.__XOPAT_LEGACY_SHIM_NO_AUTOINSTALL = true;

export const S = await bundle("shim", SHIM_SRC, `
    export {install} from "./index";
    export {setEngineForTests, gl} from "./env";
    export {LOG} from "./log";
    export {LegacyOSDAnnotations, installForwarders, FORWARDED_NAMES} from "./module";
    export {LegacyFabricWrapper} from "./wrapper";
    export {LegacyAnnotation, unwrap, lazyObjectList, ProxyCache} from "./objects";
    export {resetModeAdapterForTests, toolIdOfMode} from "./modes";
`);

const F = {
    decodeFabricGeometry: G.fabricCompat.decodeFabricGeometry, encodeFabricGeometry: G.fabricCompat.encodeFabricGeometry,
    ownMatrix: G.fabricCompat.ownMatrix, frameOf: G.fabricCompat.frameOf, multiply: G.fabricCompat.multiply,
    apply: G.fabricCompat.apply, invert: G.fabricCompat.invert, encodeNativeObject: G.encodeNativeObject,
    decodeNativeItem: G.decodeNativeItem, decodeNative: G.decodeNative, nativeModelOf: G.nativeModelOf,
    factoryShim: G.factoryShim, SHAPE_FACTORY_ID: G.SHAPE_FACTORY_ID, FACTORY_ID_SHAPE: G.FACTORY_ID_SHAPE,
};

/** A stand-in of the WebGL engine module with real layers. */
export function makeEngine({ viewers = 1 } = {}) {
    class Engine {
        static Shape = G.Shape; static Tool = G.Tool; static CreateTool = G.CreateTool;
        static PathTool = G.PathTool; static DragShapeTool = G.DragShapeTool;
        static geometry = G.geometry; static brush = { traceMask: G.traceMask, maskToRings: G.maskToRings };
        static fabric = F; static DOMAIN = "annotations";
    }
    const engine = new Engine();
    const handlers = new Map();
    engine.events = [];
    engine.addHandler = (n, fn) => { (handlers.get(n) ?? handlers.set(n, []).get(n)).push(fn); };
    engine.removeHandler = (n, fn) => handlers.set(n, (handlers.get(n) || []).filter(f => f !== fn));
    engine.handlerCount = () => [...handlers.values()].reduce((a, l) => a + l.length, 0);
    engine.raise = (n, e) => { engine.events.push({ name: n, ...e }); for (const fn of handlers.get(n) || []) fn(e); };

    const presets = new G.PresetRegistry();
    const a = presets.create("#ff0000", "Tumor");
    const b = presets.create("#00ff00", "Stroma", "rect");
    const tools = new G.ToolRegistry();
    for (const d of G.BUILTIN_TOOLS) tools.register(d, true);
    let active = { primary: a.presetID, secondary: null };
    engine.presets = presets;
    engine.tools = tools;
    engine.toolId = "select";
    engine.settings = { fillOpacity: 0.25, strokeOpacity: 1, strokePx: 1.5, dotPx: 1.6, pointPx: 5, dashPx: 8, lodPx: 3,
        buildBudgetMs: 10, gpuBudgetBytes: 1 << 20, brushPx: 20, textPx: 16, hitTolerancePx: 5, snapEnabled: false, snapPx: 10,
        labelMaxCount: 300, labelMinPx: 24, showLabels: true, commentsEnabled: true };
    engine.visible = true; engine.interactionEnabled = true;
    engine.activePresetId = (btn = "primary") => active[btn] ?? active.primary;
    engine.boundPresetId = (btn = "primary") => active[btn] ?? null;
    engine.setActivePreset = (id, btn = "primary") => { active[btn] = id; engine.raise("preset-select", { presetId: id, button: btn }); };
    engine.registerProps = (owner, schema) => G.PROPS.register(owner, schema);
    engine.registerTool = d => tools.register(d);
    engine.kind = id => G.KINDS.byId(id) ?? G.KINDS.get(id);
    engine.kindTitle = id => String(id);
    engine.registerKind = k => G.KINDS.register(k);
    engine.toolTitle = id => id;
    engine.presetInUse = id => engine.layers().some(l => l.find({ presetId: id, limit: 1 }).total > 0);
    engine.setTool = (id) => {
        if (!tools.get(id)) return false;
        for (const l of engine.layers()) if (!l.setTool(id)) return false;
        engine.toolId = id; engine.raise("tool", { tool: id }); return true;
    };
    engine.updateSettings = p => { Object.assign(engine.settings, p); engine.raise("state", {}); };
    engine.setVisible = on => { engine.visible = on; engine.raise("state", {}); };
    engine.setInteractionEnabled = on => { engine.interactionEnabled = on; engine.raise("state", {}); };
    engine.defineStyle = () => () => {};
    let filters = [];
    engine.getFilters = () => filters; engine.setFilters = s => (filters = s); engine.clearFilters = () => (filters = []);
    engine.formatOptions = () => ({});
    engine.defaultFormat = () => "native";
    engine.toNativeModel = (layer, ids) => G.nativeModelOf(layer.exportModel(ids), "test");
    engine.notify = () => {};

    const doc = stubDocument({ width: 800, height: 600 });
    const layers = new Map();
    const host = {
        presets, tools, styles: new G.StyleRegistry(), guards: new G.GuardRegistry(), settings: engine.settings,
        chunkCapacity: 2048, labelProviders: new G.LabelProviders(), pillSlots: new G.PillSlots(),
        emit: (n, e) => engine.raise(n, e), notify() {}, requestTool: id => engine.setTool(id),
        activePresetId: btn => engine.activePresetId(btn), canEdit: () => true, interactive: () => true,
        t: k => k, onLayerChanged() {}, markDirty() {}, log() {},
    };
    const viewerList = [];
    for (let i = 0; i < viewers; i++) {
        const viewer = { uniqueId: `v${i}`, canvas: doc.createElement("div"), addHandler() {}, removeHandler() {},
            world: { getItemAt: () => null } };
        viewerList.push(viewer);
        layers.set(viewer, new G.GLAnnotationLayer(host, viewer));
    }
    engine.layerFor = v => layers.get(v);
    engine.layers = () => [...layers.values()];
    engine.activeLayer = () => engine.layers()[0];
    engine.locate = id => { for (const l of layers.values()) if (l.store.slotOf(id) >= 0) return { layer: l, id }; return undefined; };
    globalThis.VIEWER_MANAGER = { viewers: viewerList, addHandler() {} };
    return { engine, viewers: viewerList, layers: viewerList.map(v => layers.get(v)), presets, a, b };
}

/** A fresh shim over a fresh engine. */
export function bench(options) {
    const env = makeEngine(options);
    S.setEngineForTests(env.engine);
    S.resetModeAdapterForTests();
    S.LegacyFabricWrapper.resetForTests();
    S.LegacyOSDAnnotations.__self = undefined;
    delete globalThis.OSDAnnotations;
    S.install();
    const legacy = globalThis.OSDAnnotations.instance();
    return { ...env, legacy, OSD: globalThis.OSDAnnotations };
}

export const settle = layer => layer.whenSettled().then(() => new Promise(r => setTimeout(r, 0)));
export const square = (x, y, s = 10) => [{ x, y }, { x: x + s, y }, { x: x + s, y: y + s }, { x, y: y + s }];
