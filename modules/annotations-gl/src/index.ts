/// <reference path="../../../src/types/globals.d.ts" />
/// <reference path="../../../src/types/loader.d.ts" />

/**
 * annotations-gl — experimental WebGL2 annotation layer for millions of
 * annotations. Independent of the fabric-based `annotations` module: both can be
 * loaded at once, each keeps its own data, IO bundle and UI. See README.md.
 */
import {GLAnnotationLayer, ROI_STYLE} from "./layer";
import {ROI_GUARD_OWNER, roiConstraintGuard} from "./roi";
import type {LayerEventName, LayerHost, LayerSettings, RenderTuning, RenderTuningKey} from "./layer";
import type {AnnotationsEngine} from "./api";
import {PresetRegistry} from "./presets";
import {LabelProviders} from "./labels";
import type {LabelProvider} from "./labels";
import {PillSlots, liveCommentCount} from "./pill";
import type {PillSlot} from "./pill";
import {registerScripting} from "./scripting/api";
import {decodeNative, decodeNativeItem, encodeNative, encodeNativeObject, nativeModelOf, sniffNative} from "./formats/native";
import {decodeGeoJSON, decodeGeoJSONItem, encodeGeoJSON, encodeGeoJSONItem, sniffGeoJSON} from "./formats/geojson";
import {decodeAsapXml, encodeAsapXml, sniffAsapXml} from "./formats/asap-xml";
import {decodeQuPath, encodeQuPath, sniffQuPath} from "./formats/qupath";
import {bridgeNativeFormat, factoryShim} from "./formats/native-bridge";
import * as fabricCompat from "./fabric-compat";
import type {NativeFormat} from "./formats/native-bridge";
import {AnnotationSync} from "./sync";
import type {SyncLayer, SyncResource} from "./sync";
import {BUILTIN_TOOLS, CORRECTION_BRUSH, CreateTool, DragShapeTool, PathTool, Tool, translated} from "./tools";
import {magicWandTool} from "./tools/magic-wand";
import type {WandOptions} from "./tools/magic-wand";
import {viewportSegmentationTool} from "./tools/viewport-segmentation";
import * as raster from "./tools/raster";
import {ToolRegistry} from "./tool-registry";
import {StyleRegistry} from "./styles";
import type {StyleSpec} from "./styles";
import {GuardRegistry} from "./guards";
import type {Guard} from "./guards";
import {PolicyRegistry} from "./policies";
import type {LockPolicy} from "./policies";
import {OwnedFilters} from "./filters";
import type {AnnotationFilterSpec} from "./filters";
import {PROPS} from "./props";
import {Vocabulary} from "./vocabulary";
import {Switches, USER_OWNER} from "./switches";
import type {SwitchName} from "./switches";
import type {VocabularyEntry, VocabularySpec} from "./vocabulary";
import {fixedAreaTool} from "./ext/fixed-area";
import type {PropType} from "./props";
import type {RegisteredTool, ToolDescriptor} from "./tool-registry";
import {KINDS, kindTitle} from "./kinds";
import {densityModeOf} from "./density";
import type {RegisteredKind, ShapeKind} from "./kinds";
import * as overlay from "./overlay";
import * as geometry from "./geometry";
import {applyBrush, maskToRings, rasterize, traceMask} from "./brush";
import {BRUSH_ENGINES, splitIslands} from "./brush-engine";
import type {AnnotationRecord, GLAnnotationModel} from "./types";
import {Flag, Shape, SHAPE_FACTORY_ID, FACTORY_ID_SHAPE} from "./types";
import {AnnotationsGLPanel} from "./ui/panel";
import {SplitDemux, mergeModels} from "./split-io";

const MODULE_ID = "annotations-gl";
const PILL_MENU_SOURCE = `${MODULE_ID}:pill`;
const CONTEXTUAL_KEYS = new Set(["Escape", "Enter", "Backspace", "Delete"]);
const io = (): any => (globalThis as any).IO_PIPELINE;

/**
 * The deprecated fabric engine. A deployment enables one engine: when this module
 * is in the page registry, it is the engine and this one stays dormant. Static
 * (server-delivered registry), so the answer never depends on load order.
 */
const FABRIC_MODULE_ID = "annotations-fabric";
/** The model formats of this domain speak when they declare it (`IOFormat.model`). */
const GL_MODEL = "annotations-gl/record";
export function fabricEngineActive(): boolean {
    const meta = (globalThis as any).moduleMeta;
    return typeof meta === "function" && meta(FABRIC_MODULE_ID, "id") !== undefined;
}

const clamp = (v: unknown, lo: number, hi: number, d: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d;

function isEditableTarget(target: EventTarget | null): boolean {
    const el = (target instanceof HTMLElement ? target : document.activeElement) as HTMLElement | null;
    return !!el && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
        || el instanceof HTMLSelectElement || el.isContentEditable);
}

class AnnotationsGLModule extends (XOpatModuleSingleton as any) implements LayerHost, AnnotationsEngine {
    // Inherited from XOpatModuleSingleton (cast to any above); declared for the contract.
    declare readonly id: string;
    declare addHandler: (name: string, fn: (e: any) => void, userData?: unknown, priority?: number) => void;
    declare removeHandler: (name: string, fn: (e: any) => void) => void;
    readonly presets = new PresetRegistry();
    readonly labelProviders = new LabelProviders();
    readonly pillSlots = new PillSlots();
    readonly tools = new ToolRegistry();
    readonly styles = new StyleRegistry();
    readonly guards = new GuardRegistry();
    readonly policies = new PolicyRegistry();
    readonly vocabulary = new Vocabulary(this.presets);
    /** Per-item persistence; undefined when `ioEnabled` is off. */
    sync?: AnnotationSync;
    /** Public read type is `LayerSettings` (see api.ts); the renderer tuning rides along for the layers. */
    readonly settings: LayerSettings & RenderTuning;
    readonly chunkCapacity: number;
    /** Layers can be switched off per deployment: `"layers": false` in include.json / ENV. */
    readonly layersEnabled: boolean;
    private readonly _layers = new Map<any, GLAnnotationLayer>();
    private _activePresetId = "";
    private _secondaryPresetId = "";
    private _heldTool: {id: string; prev: string} | null = null;
    /** Editing, interaction and visibility: on unless some owner turned them off. */
    private readonly _switches = new Switches();
    private _toolId = "select";
    private _clipboard: AnnotationRecord[] = [];
    /** The fill opacity the user chose; `settings.fillOpacity` is 0 while outlines only are drawn. */
    private _fillOpacity = 0.25;
    /** Page-wide filters, per owner (see `setFilters`). */
    private readonly _filters = new OwnedFilters();
    private _contextMenu = true;
    private readonly _testPanel: boolean;
    /** Tolerance and source layer of the magic wand; `epoch` invalidates frames the pixel tools read. */
    private readonly _wand: WandOptions = {threshold: 24, shaderId: null, epoch: 0};
    /** Default keys of tools, set by a UI (see `setToolKeys`). */
    private readonly _toolKeys = new Map<string, {combos: string[]; hold: boolean}>();
    private _localeReady: Promise<void>;
    private _uiRegistered = false;
    /** False while the fabric engine is the deployment's engine (see `fabricEngineActive`). */
    readonly active: boolean = true;
    /** The IO domain of annotation data (`IO_PIPELINE.formats`), the owner id. */
    static readonly DOMAIN = MODULE_ID;
    private _panel: AnnotationsGLPanel | null = null;
    private _log: any;

    constructor() {
        super();
        const meta = (k: string, d?: any) => this.getStaticMeta(k, d);
        // Display preferences of the user (not policy): they come back with the next session.
        const pref = (k: string, lo: number, hi: number, d: number) => clamp(Number(this.getOption(k, d)), lo, hi, d);
        this._fillOpacity = pref("fillOpacity", 0, 1, 0.25);
        const outlineOnly = this.getOption("outlineOnly", false) === true;
        this._testPanel = meta("testPanel", true) !== false;
        this._activePresetId = this._remembered("preset.primary");
        this._secondaryPresetId = this._remembered("preset.secondary");
        this.settings = {
            fillOpacity: outlineOnly ? 0 : this._fillOpacity,
            outlineOnly,
            strokeOpacity: pref("strokeOpacity", 0, 1, 1),
            strokePx: pref("strokePx", 0.5, 16, 1.5),
            dotPx: 1.6,
            pointPx: 5,
            // Zoomed out, point markers shrink toward this radius (CSS px); set it to pointPx for a constant size.
            pointMinPx: clamp(meta("pointMinPx"), 0.5, 16, 2),
            dashPx: 8,
            lodPx: clamp(meta("lodPx"), 0.5, 32, 3),
            // A display preference; no default is passed, so the deployment's value is the fallback.
            densityMode: densityModeOf(this.getOption("densityMode")),
            cullPx: clamp(meta("cullPx"), 0, 32, 1),
            densityCoverage: clamp(meta("densityCoverage"), 0.05, 4, 0.35),
            clusterCellPx: clamp(meta("clusterCellPx"), 32, 512, 96),
            buildBudgetMs: clamp(meta("buildBudgetMs"), 1, 100, 10),
            gpuBudgetBytes: clamp(meta("gpuBudgetMB"), 16, 16384, 768) * 1024 * 1024,
            brushPx: 20,
            // Deployment choice, not a preference: the boolean behind the brush (see `brush-engine.ts`).
            brushEngine: meta("brushEngine", "vector") === "raster" ? "raster" : "vector",
            // User preferences, like the label toggles below.
            snapEnabled: this.getOption("snapEnabled", false) === true,
            snapPx: pref("snapPx", 2, 64, 10),
            textPx: 16,
            hitTolerancePx: clamp(meta("hitTolerancePx"), 0, 32, 5),
            labelMaxCount: clamp(meta("labelMaxCount"), 0, 10000, 300),
            labelMinPx: clamp(meta("labelMinPx"), 0, 4096, 24),
            // Display preferences of the user, not policy: session options are the right home.
            showLabels: this.getOption("showLabels", true) !== false,
            commentsEnabled: this.getOption("commentsEnabled", meta("commentsEnabled", true) !== false) !== false,
            // A display preference: annotations of other focal planes hidden, or ghosted.
            zOffPlane: this.getOption("zOffPlane", meta("zOffPlane", "hide")) === "ghost" ? "ghost" : "hide",
            // A working preference of the user: "draw only inside regions of interest".
            roiConstraint: this.getOption("roiConstraint", meta("roiConstraint", "off")) === "clip" ? "clip" : "off",
        };
        this.chunkCapacity = clamp(meta("chunkCapacity"), 256, 65536, 2048);
        this.layersEnabled = meta("layers", true) !== false;
        this._log = (globalThis as any).APPLICATION_CONTEXT?.log?.(`module.${MODULE_ID}`) ?? null;

        this._localeReady = this.loadLocale().catch(() => this.loadLocale("en"))
            .catch((e: any) => this.log("warn", "[annotations-gl] locale load failed:", e));

        // Under the fabric engine this module exists only so that elements requiring
        // it resolve; it attaches to no viewer and registers no IO, formats,
        // scripting, keys or UI — the fabric engine owns all of those.
        this.active = !fabricEngineActive();
        if (!this.active) {
            this.log("info", `[annotations-gl] '${FABRIC_MODULE_ID}' is the annotation engine of this deployment; staying dormant.`);
            return;
        }

        this._registerFormats();
        // Before the first layer exists: a layer reads `sync` when it commits.
        if (meta("ioEnabled", true) !== false) this._initSync();
        this._wireTools();
        this._wireRois();
        this._wireVocabulary();
        this.policies.on(() => {
            for (const l of this._layers.values()) l.requestRender();
            this.raiseEvent("state", {});
        });
        this._wireDraftHistory();
        this._wireViewers();
        this._wireKeys();
        this._registerContextMenu();
        this._registerPillSlots();
        registerScripting(this as any, MODULE_ID);
        if (meta("ioEnabled", true) !== false) {
            this._initIO().catch((e: any) => this.log("error", "[annotations-gl] IO init failed:", e));
        }
        // The developer panel; a deployment with a UI plugin switches it off (`"testPanel": false`).
        if (this._testPanel) {
            VIEWER_MANAGER.addHandler("before-app-init", () => this._registerUi());
            if ((globalThis as any).USER_INTERFACE?.AppBar?.Tools) this._registerUi();
        }
    }

    // ------------------------------------------------------------ LayerHost

    t(key: string, options?: any): string {
        return $.t(key, {ns: this.id, interpolation: {escapeValue: false}, ...(options || {})});
    }

    whenLocaleReady(): Promise<void> {
        return this._localeReady;
    }

    /**
     * The class new annotations get. `secondary` is the class bound to the other
     * mouse button; while none is bound it is the primary one.
     */
    activePresetId(button: "primary" | "secondary" = "primary"): string {
        if (button === "secondary" && this.presets.byId(this._secondaryPresetId)) return this._secondaryPresetId;
        // The remembered class may not have been loaded yet (it comes with the
        // slide's annotations): fall back without forgetting it.
        return (this.presets.byId(this._activePresetId) ?? this.presets.ensureDefault()).presetID;
    }

    /** Is a class bound to the right mouse button (not: falling back to the primary one). */
    hasSecondaryPreset(): boolean {
        return !!this.presets.byId(this._secondaryPresetId);
    }

    /** The class bound to a button, or null when none is (no fallback, unlike `activePresetId`). */
    boundPresetId(button: "primary" | "secondary" = "primary"): string | null {
        const id = button === "secondary" ? this._secondaryPresetId : this._activePresetId;
        return this.presets.byId(id) ? id : null;
    }

    private _remembered(key: string): string {
        try {
            const v = (this as any).cache?.get?.(key);
            return typeof v === "string" ? v.slice(0, 256) : "";
        } catch {
            return "";
        }
    }

    private _remember(key: string, value: string) {
        try {
            (this as any).cache?.set?.(key, value || undefined);
        } catch {
            // remembering the class is a convenience
        }
    }

    /**
     * Bind a class to a mouse button; `null` unbinds it. With no primary class
     * bound, new annotations get the first class there is.
     */
    setActivePreset(id: string | null, button: "primary" | "secondary" = "primary") {
        if (id !== null && !this.presets.byId(id)) return;
        if (button === "secondary") {
            this._secondaryPresetId = id ?? "";
            this._remember("preset.secondary", this._secondaryPresetId);
        } else {
            this._activePresetId = id ?? "";
            this._remember("preset.primary", this._activePresetId);
        }
        this.raiseEvent("preset-select", {presetId: id, button});
    }

    /**
     * Does the layer react to the pointer at all: interaction is on and the
     * annotations are shown. What a caller borrowing the layer checks; restore
     * its own `setInteractionEnabled` word, never this derived value.
     */
    get interactive(): boolean {
        return this._switches.on("interaction") && this._switches.on("visible");
    }

    onLayerChanged(layer: GLAnnotationLayer, kind: string) {
        this.raiseEvent("change", {viewer: layer.viewer, layer, kind});
    }

    // ------------------------------------------------------------ split slides (split-io.ts)

    private readonly _splitDemux = new SplitDemux();

    /** Region viewers of the same split parent (`sidebyside`), or just this layer. */
    private _splitSiblings(layer: GLAnnotationLayer): GLAnnotationLayer[] {
        const parent = layer.splitParent();
        if (!parent) return [layer];
        const out: GLAnnotationLayer[] = [];
        for (const l of this._layers.values()) if (l.splitParent() === parent) out.push(l);
        return out.length ? out : [layer];
    }

    /** A region viewer takes its share of the parent's restored payload, once its crop is known. */
    onRegionViewsChanged(layer: GLAnnotationLayer) {
        const parent = layer.splitParent();
        if (!parent || !this._splitDemux.has(parent) || !layer.split) return;
        const views = layer.regionViews();
        // Several regions in one viewer (`overlaid`) show the whole slide: it takes everything.
        const rect = views.length === 1 ? views[0].rect : null;
        const key = rect ? `${rect.minX},${rect.minY},${rect.maxX},${rect.maxY}` : "*";
        const share = this._splitDemux.claim(parent, key, rect);
        if (share) layer.importModel(share.model as any, true, {format: share.format, source: "restore"});
    }

    emit(name: LayerEventName, payload: Record<string, unknown>) {
        this.raiseEvent(name, payload);
    }

    markDirty(viewer: any) {
        try {
            // With a per-item destination bound, its outbox tracks what is still owed.
            if (this._crudBound("annotation")) return;
            (this as any).io?.markDirty?.(viewer);
        } catch {
            // dirty tracking is advisory
        }
    }

    log(level: "info" | "warn" | "error", ...args: any[]) {
        if (this._log?.[level]) this._log[level](...args);
        else (console as any)[level](...args);
    }

    // ------------------------------------------------------------ switches

    /*
     * The three switches are owner-keyed: each is on unless some owner turned it
     * off. `owner` defaults to `"user"` — the word of the user's own toggles. An
     * integration passes its own id and turns its own word back, so it can never
     * re-enable what the capability gate or the user switched off.
     */

    /** May annotations be created and changed (no owner holds editing off). */
    get editingEnabled(): boolean { return this._switches.on("editing"); }
    setEditingEnabled(on: boolean, owner: string = USER_OWNER) {
        if (!this._switches.set("editing", !!on, owner)) return;
        if (!this.editingEnabled && !this.tools.get(this._toolId)?.readOnly) this.setTool("select");
        this.raiseEvent("state", {});
    }

    /** Does the layer take pointer input (no owner holds interaction off). See also `interactive`. */
    get interactionEnabled(): boolean { return this._switches.on("interaction"); }
    setInteractionEnabled(on: boolean, owner: string = USER_OWNER) {
        if (!this._switches.set("interaction", !!on, owner)) return;
        if (!this.interactionEnabled) for (const l of this._layers.values()) { l.setHover(-1); l.tool.cancel(); }
        this.raiseEvent("state", {});
    }

    /** Are the annotations drawn at all, in every viewer (no owner hides them). */
    get visible(): boolean { return this._switches.on("visible"); }
    setVisible(on: boolean, owner: string = USER_OWNER) {
        if (!this._switches.set("visible", !!on, owner)) return;
        const shown = this.visible;
        for (const l of this._layers.values()) {
            l.root.style.display = shown ? "" : "none";
            if (shown) l.requestRender();
        }
        this.raiseEvent("state", {});
    }

    /** Owners holding a switch off — for a UI that explains why editing is unavailable. */
    switchedOffBy(name: SwitchName): string[] {
        return this._switches.offBy(name);
    }

    get toolId(): string { return this._toolId; }

    /**
     * Switch the active tool in every viewer. False when the tool is unknown,
     * editing is off, or the tool refused activation (`Tool.onActivate`).
     */
    setTool(id: string, options: {presetId?: string} = {}): boolean {
        const desc = this.tools.get(id);
        if (!desc) return false;
        // Tools that only select stay available with editing switched off.
        if (!desc.readOnly && !this.editingEnabled) return false;
        // A shape and its class in one step (quick-draw shortcuts).
        if (options.presetId) this.setActivePreset(options.presetId);
        if (id === this._toolId) return true;
        const prev = this._toolId;
        const switched: GLAnnotationLayer[] = [];
        for (const l of this._layers.values()) {
            if (l.setTool(id)) { switched.push(l); continue; }
            // One viewer refused: the tool is module-wide, so nobody switches.
            for (const done of switched) done.setTool(prev);
            return false;
        }
        this._toolId = id;
        this.raiseEvent("tool", {tool: id, previous: prev});
        return true;
    }

    // ------------------------------------------------------------ extension: tools

    private _wireTools() {
        this.tools.on((ev, desc) => {
            if (ev === "added") {
                this._registerToolShortcut(desc);
                this.raiseEvent("tool-registered", {tool: desc});
            } else {
                (globalThis as any).APPLICATION_CONTEXT?.shortcuts?.unregister?.(`${MODULE_ID}.tool.${desc.id}`);
                if (this._toolId === desc.id) {
                    this._toolId = "select";
                    this.raiseEvent("tool", {tool: "select", previous: desc.id});
                }
                this.raiseEvent("tool-unregistered", {tool: desc});
            }
        });
        for (const desc of BUILTIN_TOOLS) this.tools.register(desc, true);
        this.tools.register(CORRECTION_BRUSH, true);
        // Shipped with the module, but registered the way an extension would.
        this.registerTool(fixedAreaTool(MODULE_ID, {width: 512, height: 512, mode: "area"}));
        this.registerTool(magicWandTool(MODULE_ID, this._wand));
        this.registerTool(viewportSegmentationTool(MODULE_ID, this._wand));
        // What the viewport shows changed without the view moving: frames read from it are stale.
        VIEWER_MANAGER.broadcastHandler?.("visualization-used", () => { this._wand.epoch++; });
    }

    private _registerToolShortcut(desc: RegisteredTool) {
        const shortcuts = (globalThis as any).APPLICATION_CONTEXT?.shortcuts;
        if (!shortcuts?.register) return;
        const keys = this._toolKeys.get(desc.id);
        if (keys) desc = {...desc, defaultCombos: keys.combos, hold: keys.hold};
        try {
            shortcuts.register({
                id: `${MODULE_ID}.tool.${desc.id}`,
                titleKey: desc.titleKey ?? `${MODULE_ID}:keymap.tools.${desc.id}`,
                categoryPath: [`${MODULE_ID}:keymap.category`],
                // Unbound by default: the fabric `annotations` module may be loaded
                // alongside, and a default here could take its keys.
                defaultCombos: Array.isArray(desc.defaultCombos) ? desc.defaultCombos : [],
                owner: MODULE_ID,
                scope: {requiresCanvasFocus: false, allowInInputs: false},
                ...(desc.hold ? {
                    type: "hold",
                    onPress: () => {
                        if (this._toolId === desc.id) return;
                        const prev = this._toolId;
                        if (this.setTool(desc.id)) this._heldTool = {id: desc.id, prev};
                    },
                    onRelease: () => {
                        const held = this._heldTool;
                        this._heldTool = null;
                        if (held && held.id === desc.id && this._toolId === desc.id) this.setTool(held.prev);
                    },
                } : {type: "press", handler: () => this.setTool(desc.id)}),
            });
        } catch (e) {
            this.log("warn", `[annotations-gl] shortcut of tool '${desc.id}' not registered:`, e);
        }
    }

    /**
     * Give tools default keys: `{toolId: "KeyE"}` for a key that switches to the
     * tool, `{toolId: {combo, hold: true}}` for one that keeps it active only
     * while held. The module itself ships every tool unbound — the fabric
     * `annotations` module may be loaded next to it and owns these keys there —
     * so this is for the UI that knows it is the only annotation UI on the page.
     * The user can still remap everything in the Keymap panel.
     */
    setToolKeys(keys: Record<string, string | {combo: string | string[]; hold?: boolean}>) {
        const shortcuts = (globalThis as any).APPLICATION_CONTEXT?.shortcuts;
        for (const [id, value] of Object.entries(keys || {})) {
            const combo = typeof value === "string" ? value : value?.combo;
            const combos = (Array.isArray(combo) ? combo : [combo]).filter((c): c is string => typeof c === "string" && c.length > 0);
            this._toolKeys.set(id, {combos, hold: typeof value === "object" && value?.hold === true});
            const desc = this.tools.get(id);
            if (!desc) continue;
            shortcuts?.unregister?.(`${MODULE_ID}.tool.${id}`);
            this._registerToolShortcut(desc);
        }
    }

    /** A tool changed a shared setting (the brush size, the wand's tolerance): the UI follows `state`. */
    settingsChanged() {
        this.raiseEvent("state", {});
    }

    /** Is the active tool held by its hold-to-activate key (its wheel then sizes it, as in the fabric module). */
    toolHeld(): boolean {
        return !!this._heldTool && this._heldTool.id === this._toolId;
    }

    /**
     * Add an interaction tool (the fabric module's "custom mode"). It shows in the
     * toolbar, gets a remappable shortcut and is switched to with `setTool(id)`.
     * Subclass `AnnotationsGLModule.Tool` (or `CreateTool`, `PathTool`,
     * `DragShapeTool`). Returns the function that removes it again.
     */
    registerTool(desc: ToolDescriptor): () => void {
        return this.tools.register(desc);
    }

    /** Title of a registered tool, translated. */
    toolTitle(id: string): string {
        const desc = this.tools.get(id);
        if (!desc) return id;
        if (desc.titleKey) return $.t(desc.titleKey);
        return desc.builtin ? this.t(`keymap.tools.${id}`) : id;
    }

    /**
     * Lend the toolbar to a caller: switch to a tool (optionally with a class),
     * wait for the user to draw one annotation, then restore the previous tool
     * and class. Resolves with the new annotation's id, or null when the tool
     * refused, the user switched tools, or `signal` aborted.
     */
    armTool(id: string, options: {viewer?: any; presetId?: string; signal?: AbortSignal} = {}): Promise<number | null> {
        const prevTool = this._toolId, prevPreset = this._activePresetId;
        if (options.signal?.aborted) return Promise.resolve(null);
        if (options.presetId) this.setActivePreset(options.presetId);
        // The class the caller lent is taken back — also when none was bound before.
        const restorePreset = () => {
            if (options.presetId && this._activePresetId === options.presetId && prevPreset !== options.presetId) {
                this.setActivePreset(prevPreset || null);
            }
        };
        if (!this.setTool(id)) {
            restorePreset();
            return Promise.resolve(null);
        }
        return new Promise(resolve => {
            let settled = false;
            const finish = (value: number | null) => {
                if (settled) return;
                settled = true;
                this.removeHandler("annotation-drawn", onDrawn);
                this.removeHandler("tool", onTool);
                options.signal?.removeEventListener("abort", onAbort);
                restorePreset();
                if (this._toolId === id && prevTool !== id) this.setTool(prevTool);
                resolve(value);
            };
            const onDrawn = (e: any) => {
                if (options.viewer && e.viewer !== options.viewer) return;
                finish(e.id);
            };
            const onTool = (e: any) => { if (e.tool !== id) finish(null); };
            const onAbort = () => finish(null);
            this.addHandler("annotation-drawn", onDrawn);
            this.addHandler("tool", onTool);
            options.signal?.addEventListener("abort", onAbort);
        });
    }

    // ------------------------------------------------------------ regions of interest

    private _roiGuardOff: (() => void) | null = null;

    /** The ROI look, and the "draw only inside ROIs" guard while it is switched on. */
    private _wireRois() {
        this.styles.define(ROI_STYLE, {fillOpacity: 0, strokeScale: 1.5, dash: [10, 6]});
        this._applyRoiGuard();
    }

    /**
     * The constraint is a guard like any extension's, registered only while it
     * is on: with it off, an edit does not pay for it.
     */
    private _applyRoiGuard() {
        const on = this.settings.roiConstraint === "clip";
        if (on === !!this._roiGuardOff) return;
        if (!on) {
            this._roiGuardOff?.();
            this._roiGuardOff = null;
            return;
        }
        this._roiGuardOff = this.guards.register(ROI_GUARD_OWNER, roiConstraintGuard(() => this.t("messages.roiOutside")));
    }

    // ------------------------------------------------------------ extension: styles, props, guards

    /**
     * Define a named look for individual annotations (see `styles.ts`); assign it
     * with `layer.setStyle(ids, id)`. Returns the function that removes it.
     */
    defineStyle(id: string, spec: StyleSpec): () => void {
        return this.styles.define(id, spec);
    }

    /** Change a defined style; every annotation carrying it follows at once. */
    updateStyle(id: string, spec: StyleSpec): boolean {
        return this.styles.update(id, spec);
    }

    /**
     * Declare custom annotation properties (see `props.ts`) so they survive
     * validation, history and export. Returns the function that withdraws them.
     */
    registerProps(ownerId: string, schema: Record<string, PropType>, options: {transient?: boolean} = {}): () => void {
        return PROPS.register(ownerId, schema, options);
    }

    /**
     * Have a say over creates, updates and deletes before they are committed
     * (see `guards.ts`). Returns the function that removes the guard.
     */
    registerGuard(ownerId: string, guard: Guard): () => void {
        return this.guards.register(ownerId, guard);
    }

    /**
     * Say what locking means for annotations you own (see `policies.ts`): return
     * a partial `{locked, mutable, releasable, reason}` or nothing. Returns the
     * function that removes the policy.
     */
    registerLockPolicy(ownerId: string, policy: LockPolicy): () => void {
        return this.policies.registerLockPolicy(ownerId, policy);
    }

    /**
     * Declare that something in this deployment acts on `private` annotations;
     * only then is the private toggle offered. Returns the function that withdraws it.
     */
    registerPrivacyProvider(ownerId: string): () => void {
        return this.policies.registerPrivacyProvider(ownerId);
    }

    isPrivacySupported(): boolean {
        return this.policies.privacySupported;
    }

    /**
     * Whether annotations flagged `private` must be left out of everything this
     * module writes out (bundle exports to any sink, file exports, `encode`).
     * Decided by the deployment alone (`exportPrivate` static meta, default `true`
     * = private annotations ARE exported), never by a session or by whether a
     * privacy provider is registered — the fabric module's contract.
     */
    privacyExcludesExport(): boolean {
        return this.getStaticMeta("exportPrivate", true) === false;
    }

    // ------------------------------------------------------------ filters in every viewer

    /*
     * Page-wide filters: they apply in every viewer, also ones opened later, on
     * top of each layer's own (`layer.setFilters`). Kept per owner like the
     * layer's (default `"user"`), so two callers never overwrite each other.
     */

    /** Replace one owner's page-wide filters. Returns them normalized. */
    setFilters(specs: unknown, owner?: string): AnnotationFilterSpec[] {
        const out = this._filters.set(specs, owner);
        this._pushPageFilters();
        return out;
    }

    getFilters(owner?: string): AnnotationFilterSpec[] {
        return this._filters.get(owner);
    }

    addFilter(spec: unknown, owner?: string): AnnotationFilterSpec[] {
        const out = this._filters.add(spec, owner);
        this._pushPageFilters();
        return out;
    }

    removeFilter(id: string, owner?: string): AnnotationFilterSpec[] {
        if (this._filters.remove(id, owner)) this._pushPageFilters();
        return this.getFilters(owner);
    }

    /** Drop one owner's page-wide filters (default `"user"`). */
    clearFilters(owner?: string) {
        if (this._filters.clear(owner)) this._pushPageFilters();
    }

    private _pushPageFilters() {
        const all = this._filters.all();
        for (const l of this._layers.values()) l.setPageFilters(all);
    }

    /** One line describing a filter, for a badge: "Class: Tumour, Stroma". */
    describeFilter(spec: AnnotationFilterSpec, layer?: GLAnnotationLayer): string {
        if (spec.type === "rect" && spec.rect) {
            const r = spec.rect;
            return this.t(spec.mode === "contain" ? "filters.rectContain" : "filters.rect",
                {x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height)});
        }
        const name = (v: string | number): string => {
            const s = String(v);
            if (spec.type === "preset") return this.presets.nameOf(this.presets.byId(s)) || s;
            if (spec.type === "kind") return this.kindTitle(s);
            if (spec.type === "layer") return layer?.layers.byId(s)?.name ?? s;
            return s;
        };
        const values = (spec.values || []).map(name);
        const shown = values.slice(0, 3).join(", ") + (values.length > 3 ? ` +${values.length - 3}` : "");
        return this.t(`filters.${spec.type}`, {values: shown});
    }

    /** The viewer layer holding the annotation with this persisted id, with its runtime id. */
    locateUid(uid: string | number): {layer: GLAnnotationLayer; id: number} | undefined {
        for (const layer of this._layers.values()) {
            const id = layer.idOfUid(uid);
            if (id !== undefined && id !== null && id >= 0) return {layer, id};
        }
        return undefined;
    }

    requestTool(id: string): boolean {
        return this.setTool(id);
    }

    /**
     * Let the viewers pan and zoom although the active tool holds the slide
     * still — the programmatic side of the "navigate" hold shortcut. The tool
     * stays active and keeps its unfinished drawing.
     */
    setNavigationHeld(on: boolean) {
        for (const l of this._layers.values()) l.setNavigationHeld(on);
    }

    notify(viewer: any, text: string) {
        const dialogs = (globalThis as any).Dialogs;
        const target = dialogs?.forViewer?.(viewer, {position: "top"}) || dialogs;
        target?.show?.(text, 4000, dialogs?.MSG_WARN);
    }

    /**
     * Undo/redo inside an unfinished drawing: while the focused viewer's tool
     * reports steps of its own (`Tool.canUndo`), the application's undo goes to
     * the tool instead of reverting the last committed change.
     */
    private _wireDraftHistory() {
        const history = (globalThis as any).APPLICATION_CONTEXT?.history;
        if (!history?.registerProvider) return;
        const tool = () => (this.interactive ? this.activeLayer()?.tool : undefined);
        history.registerProvider({
            importance: 10,
            canUndo: () => !!tool()?.canUndo(),
            canRedo: () => !!tool()?.canRedo(),
            undo: async () => !!tool()?.undo(),
            redo: async () => !!tool()?.redo(),
        });
    }

    /**
     * Ask the user to pick an annotation. Switches to the select tool, shows
     * `message` in the viewport and resolves with the first annotation they
     * select that passes `filter` — or null when they press Escape, switch
     * tools, or `signal` aborts. The previous tool is restored either way.
     */
    requestSelection(options: {message?: string; viewer?: any; signal?: AbortSignal;
        filter?: (record: AnnotationRecord, layer: GLAnnotationLayer) => boolean} = {}):
        Promise<{viewer: any; layer: GLAnnotationLayer; id: number} | null> {
        if (options.signal?.aborted || !this.interactive) return Promise.resolve(null);
        const prevTool = this._toolId;
        if (!this.setTool("select")) return Promise.resolve(null);
        const dialogs = (globalThis as any).Dialogs;
        const toast = options.viewer ? (dialogs?.forViewer?.(options.viewer, {position: "top"}) || dialogs) : dialogs;
        toast?.show?.(options.message || this.t("messages.selectAnnotation"), 600000, dialogs?.MSG_INFO);
        return new Promise(resolve => {
            let settled = false;
            const finish = (value: {viewer: any; layer: GLAnnotationLayer; id: number} | null) => {
                if (settled) return;
                settled = true;
                this.removeHandler("annotation-selection-changed", onSelect);
                this.removeHandler("tool", onTool);
                VIEWER_MANAGER.removeHandler("key-down", onKey);
                options.signal?.removeEventListener("abort", onAbort);
                toast?.hide?.(false);
                if (this._toolId === "select" && prevTool !== "select") this.setTool(prevTool);
                resolve(value);
            };
            const onSelect = (e: any) => {
                if (!e.fromCanvas || (options.viewer && e.viewer !== options.viewer)) return;
                const id = e.layer.selectedIds()[0];
                const rec = id === undefined ? null : e.layer.get(id);
                if (!rec || e.layer.selectedIds().length !== 1) return;
                let ok = true;
                try {
                    ok = !options.filter || options.filter(rec, e.layer) === true;
                } catch (err) {
                    this.log("warn", "[annotations-gl] requestSelection filter threw:", err);
                    ok = false;
                }
                if (ok) finish({viewer: e.viewer, layer: e.layer, id});
            };
            const onTool = (e: any) => { if (e.tool !== "select") finish(null); };
            const onKey = (e: any) => { if (e.key === "Escape") finish(null); };
            const onAbort = () => finish(null);
            this.addHandler("annotation-selection-changed", onSelect);
            this.addHandler("tool", onTool);
            VIEWER_MANAGER.addHandler("key-down", onKey);
            options.signal?.addEventListener("abort", onAbort);
        });
    }

    // ------------------------------------------------------------ extension: vocabulary

    /**
     * Declare the closed set of class values an integration accepts (see
     * `vocabulary.ts`). Unless `allowFreeform`, giving an annotation a class
     * outside the set is refused. Returns the function that withdraws it.
     */
    setVocabulary(spec: VocabularySpec): () => void {
        return this.vocabulary.set(spec);
    }

    extendVocabulary(ownerId: string, values: (VocabularyEntry | string)[]): boolean {
        return this.vocabulary.extend(ownerId, values);
    }

    /** The class value of a preset under the active vocabulary. */
    classValueOf(presetId: string): string | undefined {
        return this.vocabulary.classValueOf(this.presets.byId(presetId));
    }

    /** Vocabulary entries that have no class yet. */
    unusedVocabularyEntries(): VocabularyEntry[] {
        return this.vocabulary.unused();
    }

    /** The class standing for a vocabulary value, created when missing; null for a value outside it. */
    addVocabularyPreset(value: string, opts: {presetId?: string; kind?: string; color?: string} = {}): string | null {
        return this.vocabulary.presetFor(value, opts)?.presetID ?? null;
    }

    private _wireVocabulary() {
        this.guards.register(`${MODULE_ID}.vocabulary`, this.vocabulary.guard(() => this.t("messages.classNotAllowed")));
        this.vocabulary.on(() => this.raiseEvent("vocabulary-changed", {vocabulary: this.vocabulary.active}));
    }

    // ------------------------------------------------------------ extension: kinds

    /**
     * Add a shape kind (the fabric module's "object factory"); see `ShapeKind`
     * in `kinds.ts`. Returns the type code to put in `record.type`. A kind stays
     * for the lifetime of the page.
     */
    registerKind(kind: ShapeKind): number {
        const known = KINDS.byId(kind?.id);
        const code = KINDS.register(kind);
        if (!known) this.raiseEvent("kind-registered", {kind: KINDS.get(code)});
        return code;
    }

    /** A kind by id (`"rect"`) or type code. */
    kind(idOrCode: string | number): RegisteredKind | undefined {
        return typeof idOrCode === "number" ? KINDS.get(idOrCode) : KINDS.byId(idOrCode);
    }

    kinds(): RegisteredKind[] {
        return KINDS.list();
    }

    kindTitle(idOrCode: string | number): string {
        return kindTitle(this.kind(idOrCode), key => this.t(key));
    }

    /** Apply a settings patch to every layer (render settings are shared by reference). */
    updateSettings(patch: Partial<LayerSettings> & {showMeasurements?: boolean}) {
        const {showMeasurements, ...rest} = patch;
        // Renderer tuning is deployment config, not a setting: a caller passing it (untyped JS) changes nothing.
        for (const key of ["buildBudgetMs", "gpuBudgetBytes"] satisfies RenderTuningKey[]) delete (rest as Record<string, unknown>)[key];
        // Former name of `showLabels`.
        if (showMeasurements !== undefined && rest.showLabels === undefined) rest.showLabels = !!showMeasurements;
        // The fill the user chose survives an "outlines only" spell.
        if (rest.fillOpacity !== undefined) this._fillOpacity = clamp(rest.fillOpacity, 0, 1, this._fillOpacity);
        Object.assign(this.settings, rest);
        if (rest.snapPx !== undefined) this.settings.snapPx = clamp(rest.snapPx, 2, 64, 10);
        if (rest.outlineOnly !== undefined) this.settings.outlineOnly = !!rest.outlineOnly;
        if (rest.zOffPlane !== undefined) {
            this.settings.zOffPlane = rest.zOffPlane === "ghost" ? "ghost" : "hide";
            this.setOption("zOffPlane", this.settings.zOffPlane);
        }
        if (rest.roiConstraint !== undefined) {
            this.settings.roiConstraint = rest.roiConstraint === "clip" ? "clip" : "off";
            this.setOption("roiConstraint", this.settings.roiConstraint);
            this._applyRoiGuard();
        }
        if (rest.densityMode !== undefined) {
            this.settings.densityMode = densityModeOf(rest.densityMode);
            this.setOption("densityMode", this.settings.densityMode);
        }
        this.settings.fillOpacity = this.settings.outlineOnly ? 0 : this._fillOpacity;
        for (const key of ["showLabels", "commentsEnabled", "snapEnabled", "outlineOnly"] as const) {
            if (rest[key] !== undefined) this.setOption(key, !!rest[key]);
        }
        if (rest.fillOpacity !== undefined) this.setOption("fillOpacity", this._fillOpacity);
        for (const key of ["strokeOpacity", "strokePx", "snapPx"] as const) {
            if (rest[key] !== undefined) this.setOption(key, this.settings[key]);
        }
        for (const l of this._layers.values()) l.requestRender();
        this.raiseEvent("state", {});
    }

    // ------------------------------------------------------------ viewers

    private _attach(viewer: any) {
        if (!viewer || this._layers.has(viewer)) return;
        try {
            const layer = new GLAnnotationLayer(this, viewer);
            if (!layer.renderer.available) {
                this.log("warn", "[annotations-gl] WebGL2 is not available; the layer draws nothing.");
            }
            layer.setTool(this._toolId);
            layer.root.style.display = this.visible ? "" : "none";
            if (!this._filters.empty) layer.setPageFilters(this._filters.all());
            this._layers.set(viewer, layer);
            this.raiseEvent("viewer-attached", {viewer, layer});
        } catch (e) {
            this.log("error", "[annotations-gl] could not attach to viewer:", e);
        }
    }

    private _detach(viewer: any) {
        const layer = this._layers.get(viewer);
        if (!layer) return;
        layer.destroy();
        this._layers.delete(viewer);
        this.raiseEvent("viewer-detached", {viewer});
    }

    private _wireViewers() {
        VIEWER_MANAGER.addHandler("viewer-create", (e: any) => this._attach(e.viewer));
        VIEWER_MANAGER.addHandler("viewer-destroy", (e: any) => this._detach(e.viewer));
        for (const v of VIEWER_MANAGER.viewers || []) this._attach(v);
    }

    /** The layer bound to a viewer. */
    layerFor(viewer: any): GLAnnotationLayer | undefined {
        return viewer ? this._layers.get(viewer) : undefined;
    }

    /** The layer of the focused viewer, for UI that acts on "the current slide". */
    activeLayer(): GLAnnotationLayer | undefined {
        return this.layerFor(VIEWER_MANAGER.get?.()) ?? this._layers.values().next().value;
    }

    layers(): GLAnnotationLayer[] {
        return Array.from(this._layers.values());
    }

    /**
     * The viewer layer holding an annotation. Ids are unique across viewers, so
     * an id alone (a reference kept by an integration, a fabric-era `incrementId`)
     * names one annotation on the page.
     */
    locate(id: number): {layer: GLAnnotationLayer; id: number} | undefined {
        if (typeof id !== "number" || !Number.isFinite(id)) return undefined;
        for (const layer of this._layers.values()) if (layer.store.slotOf(id) >= 0) return {layer, id};
        return undefined;
    }

    // ------------------------------------------------------------ keys

    private _wireKeys() {
        VIEWER_MANAGER.addHandler("key-down", (e: any) => {
            if (!CONTEXTUAL_KEYS.has(e.key) || e.ctrlKey || e.metaKey || e.altKey) return;
            if (isEditableTarget(e.target)) return;
            if (!this.interactive) return;
            const layer = this.layerFor(e.focusCanvas) ?? (e.key === "Delete" ? this.activeLayer() : undefined);
            if (layer?.handleKey(e.key)) e.preventDefault?.();
        });
        const shortcuts = (globalThis as any).APPLICATION_CONTEXT?.shortcuts;
        if (!shortcuts?.register) return;
        const press = (id: string, fn: (ctx: any) => void) => shortcuts.register({
            id: `${MODULE_ID}.${id}`,
            titleKey: `${MODULE_ID}:keymap.${id}`,
            categoryPath: [`${MODULE_ID}:keymap.category`],
            defaultCombos: [],
            owner: MODULE_ID,
            type: "press",
            scope: {requiresCanvasFocus: false, allowInInputs: false},
            handler: fn,
        });
        press("copy", ({viewer}) => this.copy(this.layerFor(viewer) ?? this.activeLayer()));
        press("paste", ({viewer}) => this.paste(this.layerFor(viewer) ?? this.activeLayer()));
        press("toggleVisible", () => this.setVisible(!this._switches.on("visible")));
        // Drawing tools hold the slide still; this key hands it back for as long
        // as it is down, without leaving the tool or dropping an unfinished shape.
        shortcuts.register({
            id: `${MODULE_ID}.navigate`,
            titleKey: `${MODULE_ID}:keymap.navigate`,
            categoryPath: [`${MODULE_ID}:keymap.category`],
            defaultCombos: [],
            owner: MODULE_ID,
            type: "hold",
            scope: {requiresCanvasFocus: false, allowInInputs: false},
            onPress: () => this.setNavigationHeld(true),
            onRelease: () => this.setNavigationHeld(false),
        });
    }

    // ------------------------------------------------------------ clipboard

    copy(layer: GLAnnotationLayer | undefined) {
        if (!layer) return;
        this._clipboard = layer.selectedIds().map(id => layer.get(id)).filter((r): r is AnnotationRecord => !!r);
        this.raiseEvent("state", {});
    }

    /** Copy the selection, then delete what of it may be deleted. */
    cut(layer: GLAnnotationLayer | undefined) {
        if (!layer || !this.editingEnabled) return;
        this.copy(layer);
        layer.removeSelection();
    }

    get clipboardSize(): number { return this._clipboard.length; }

    /** Paste the clipboard centred at `at` (image px), else offset from the original. */
    paste(layer: GLAnnotationLayer | undefined, at?: {x: number; y: number}) {
        if (!layer || !this._clipboard.length || !this.editingEnabled) return;
        let dx = 20, dy = 20;
        if (at) {
            let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
            for (const r of this._clipboard) for (const ring of r.rings) for (let i = 0; i + 1 < ring.length; i += 2) {
                minX = Math.min(minX, ring[i]); maxX = Math.max(maxX, ring[i]);
                minY = Math.min(minY, ring[i + 1]); maxY = Math.max(maxY, ring[i + 1]);
            }
            if (Number.isFinite(minX)) { dx = at.x - (minX + maxX) / 2; dy = at.y - (minY + maxY) / 2; }
        }
        const user = (globalThis as any).XOpatUser?.instance?.();
        const author = user?.id ? {id: user.id, name: user.name} : undefined;
        const created = Date.now();
        const copies = this._clipboard.map(r => {
            // A paste is a new annotation by this user: it takes the shape, class and
            // labels, never the original's identity, remote record (`props`/`carry` may
            // hold a server id), lock, discussion or origin group.
            const {id: _id, uid: _uid, props: _props, carry: _carry, readOnly: _ro, locked: _locked,
                comments: _comments, sessionID: _session, group: _group, order: _order, ...c} = translated(r, dx, dy);
            return {...c, author, created, layerId: layer.layers.byId(c.layerId) ? c.layerId : undefined};
        });
        const ids = layer.add(copies);
        setTimeout(() => layer.selectIds(ids), 0);
    }

    // ------------------------------------------------------------ context menu

    /**
     * A right-click on an annotation that is not selected makes it the selection
     * first, so the menu is about what was clicked. The pill's "more" button is
     * about the selection it sits on, not about whatever lies under the pill.
     */
    private _selectUnderMenu(layer: GLAnnotationLayer, ctx: any) {
        if (!ctx || ctx.source === PILL_MENU_SOURCE) return;
        const ev = ctx.event;
        // A menu opened from another surface (e.g. a list) carries that surface's event.
        const p = ev && Number.isFinite(ev.clientX) && (ctx.source ?? "canvas") === "canvas"
            ? layer.imagePointFromClient(ev.clientX, ev.clientY) ?? ctx.pixelPosition
            : ctx.pixelPosition;
        if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return;
        const hit = layer.hitTest(p.x, p.y)[0];
        if (hit !== undefined && !layer.selectedIds().includes(hit)) layer.selectIds([hit]);
    }

    private _registerContextMenu() {
        const cm = (globalThis as any).CanvasContextMenu;
        if (!cm?.register) return;
        // What every provider receives as `ctx.selection` / `ctx.active`: ids of
        // this viewer's annotations (resolve them with `layerFor(viewer).get(id)`).
        cm.registerSelectionResolver?.(MODULE_ID, (viewer: any, ctx?: any) => {
            const layer = this.layerFor(viewer);
            if (!layer || !this.interactive) return [];
            // A gesture in progress vetoes the menu (provider below); don't reselect under it.
            if (!layer.busy) this._selectUnderMenu(layer, ctx);
            return layer.selectedIds();
        });
        cm.register(MODULE_ID, (ctx: any) => {
            const layer = this.layerFor(ctx.viewer);
            if (!layer || !this.interactive) return [];
            if (layer.busy) return false;
            // A UI plugin brings its own menu; the veto above stays the module's.
            if (!this._contextMenu) return [];
            this._selectUnderMenu(layer, ctx);
            const ids = layer.selectedIds();
            const items: any[] = [];
            if (ids.length) {
                items.push({title: this.t("menu.header", {count: ids.length})});
                const recs = ids.map(id => layer.get(id)).filter(Boolean) as AnnotationRecord[];
                const allLocked = recs.every(r => r.locked || r.readOnly);
                const allPrivate = recs.every(r => r.private);
                if (this.editingEnabled) {
                    items.push({
                        title: this.t("menu.setClass"), icon: "ph-tag",
                        children: this.presets.all().map(pr => ({
                            title: this.presets.nameOf(pr),
                            action: () => layer.updateMany(ids, r => ({...r, presetId: pr.presetID}), {label: "preset", source: "user"}),
                        })),
                    });
                    if (this.layersEnabled) {
                        items.push({
                            title: this.t("menu.moveToLayer"), icon: "ph-stack",
                            children: layer.layers.ordered().map(l => ({
                                title: l.name,
                                action: () => layer.updateMany(ids, r => ({...r, layerId: l.id}), {label: "layer", source: "user"}),
                            })),
                        });
                    }
                    items.push({title: this.t(allLocked ? "menu.unlock" : "menu.lock"), icon: allLocked ? "ph-lock-open" : "ph-lock",
                        action: () => layer.setFlags(ids.filter(id => !layer.get(id)?.readOnly), {locked: !allLocked}, {source: "user"})});
                    if (this.isPrivacySupported()) {
                        items.push({title: this.t(allPrivate ? "menu.makePublic" : "menu.makePrivate"), icon: "ph-eye-slash",
                            action: () => layer.setFlags(ids, {private: !allPrivate}, {source: "user"})});
                    }
                }
                items.push({title: this.t("menu.copy"), icon: "ph-copy", action: () => this.copy(layer)});
                if (ids.length === 1) items.push({title: this.t("menu.focus"), icon: "ph-crosshair", action: () => layer.focus(ids[0])});
                if (this.editingEnabled) items.push({title: this.t("menu.delete"), icon: "ph-trash", action: () => layer.removeSelection()});
            }
            if (this._clipboard.length && this.editingEnabled) {
                // Where the menu was opened (image px); without one, next to the originals.
                const p = ctx.pixelPosition;
                const at = p && Number.isFinite(p.x) && Number.isFinite(p.y) ? {x: p.x, y: p.y} : undefined;
                items.push({title: this.t("menu.paste", {count: this._clipboard.length}), icon: "ph-clipboard",
                    action: () => this.paste(layer, at)});
            }
            return items;
        }, 18);
    }

    /**
     * Switch the module's own right-click menu off (a UI plugin that offers a
     * fuller one does). A drawing in progress still keeps any menu from opening.
     */
    setContextMenuEnabled(on: boolean) {
        this._contextMenu = !!on;
    }

    // ------------------------------------------------------------ labels + pill

    /**
     * Supply the label of annotations from outside (see `labels.ts` for the
     * resolution order). Returns the function that unregisters it.
     */
    registerLabelProvider(id: string, fn: LabelProvider, priority = 0): () => void {
        return this.labelProviders.register(id, fn, priority);
    }

    /** Add a slot (text, or an icon button) to the selected annotation's pill. */
    registerPillSlot(slot: PillSlot): () => void {
        return this.pillSlots.register(slot);
    }

    private _registerPillSlots() {
        this.pillSlots.register({
            id: "value", order: 0,
            text: c => c.label.text,
        });
        this.pillSlots.register({
            id: "comments", order: 10,
            visible: () => this.settings.commentsEnabled,
            icon: () => "ph-chat-teardrop-dots",
            count: c => liveCommentCount(c.record.comments),
            onClick: c => {
                // A UI that shows comments itself says so by setting `handled`.
                const event = {viewer: c.viewer, layer: c.layer, id: c.id, handled: false};
                this.raiseEvent("comments-control-clicked", event);
                // Otherwise they are read and written in the developer panel's Selection tab.
                if (!event.handled && this._testPanel) this.openPanel("selection");
            },
        });
        this.pillSlots.register({
            id: "lock", order: 20,
            icon: c => this.policies.lockState(c.record).locked ? "ph-lock" : "ph-lock-open",
            color: c => this.policies.lockState(c.record).locked ? "#dc2626" : undefined,
            onClick: c => {
                // An imposed lock is not the user's to lift.
                if (!this.editingEnabled || !this.policies.lockState(c.record).releasable) return;
                c.layer.setFlags([c.id], {locked: !c.record.locked}, {source: "user"});
            },
        });
        this.pillSlots.register({
            id: "more", order: 30,
            icon: () => "ph-dots-three",
            onClick: c => {
                this.raiseEvent("annotation-more-clicked",
                    {viewer: c.viewer, layer: c.layer, id: c.id, clientX: c.clientX, clientY: c.clientY});
                const b = c.layer.bbox(c.id);
                if (!c.event) return;
                (globalThis as any).CanvasContextMenu?.open?.({
                    event: c.event, viewer: c.viewer, source: PILL_MENU_SOURCE,
                    pixelPosition: b ? {x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2} : undefined,
                });
            },
        });
    }

    /** Is a preset used by an annotation of any open viewer. */
    presetInUse(presetId: string): boolean {
        const index = this.presets.byId(presetId)?.index;
        if (index === undefined) return false;
        for (const l of this._layers.values()) {
            const st = l.store;
            for (let s = 0; s < st.used; s++) if (st.type[s] && st.preset[s] === index) return true;
        }
        return false;
    }

    // ------------------------------------------------------------ formats + IO

    private _bridgeDeps() {
        return {
            version: String(this.getStaticMeta("version", "0.1.0")),
            defaultPresetId: () => this.activePresetId(),
            viewerFor: (fctx: any) => (fctx?.io ? io().viewerFor?.(fctx.io) : undefined),
        };
    }

    private _registerFormats() {
        const formats = io()?.formats;
        if (!formats?.register) return;
        const version = String(this.getStaticMeta("version", "0.1.0"));
        // Formats other elements register on this domain (DICOM SR, EMPAIA, a
        // third-party codec) were written against the fabric engine's native model.
        // They are served unchanged: the registry wraps every format that does not
        // declare this module's model in the bridge — before and after this call.
        formats.setModelAdapter?.(MODULE_ID, {
            model: GL_MODEL,
            adapt: (f: any) => bridgeNativeFormat(MODULE_ID, f, this._bridgeDeps()),
        });
        formats.register({
            domain: MODULE_ID,
            id: "native",
            model: GL_MODEL,
            title: () => this.t("formats.native"),
            extensions: [".json"],
            contentType: "application/json",
            encode: (model: GLAnnotationModel, fctx: any) => encodeNative(model, version, fctx?.options?.exportsPresets !== false),
            decode: (data: unknown) => decodeNative(data),
            encodeItem: (rec: AnnotationRecord) => this._nativeItem(rec),
            decodeItem: (raw: unknown) => decodeNativeItem(raw),
            sniff: (_d: unknown, hint: any) => sniffNative(hint?.json),
        });
        formats.register({
            domain: MODULE_ID,
            id: "geo-json",
            model: GL_MODEL,
            title: () => this.t("formats.geoJson"),
            extensions: [".xo.geo.json", ".geojson", ".geo.json"],
            contentType: "application/geo+json",
            encode: (model: GLAnnotationModel, fctx: any) => encodeGeoJSON(model, fctx?.options?.exportsPresets !== false),
            decode: (data: unknown) => decodeGeoJSON(data),
            encodeItem: (rec: AnnotationRecord) => encodeGeoJSONItem(rec, this.presets.byId(rec.presetId)?.color),
            decodeItem: (raw: unknown) => decodeGeoJSONItem(raw),
            sniff: (_d: unknown, hint: any) => sniffGeoJSON(hint?.json),
        });
        formats.register({
            domain: MODULE_ID,
            id: "asap-xml",
            model: GL_MODEL,
            title: () => this.t("formats.asapXml"),
            description: () => this.t("formats.asapXmlDescription"),
            extensions: [".xml"],
            contentType: "application/xml",
            lossy: () => this.t("formats.asapXmlLossy"),
            encode: (model: GLAnnotationModel, fctx: any) => encodeAsapXml(model, fctx?.options),
            decode: (data: unknown) => decodeAsapXml(data),
            sniff: (data: unknown) => sniffAsapXml(data),
        });
        formats.register({
            domain: MODULE_ID,
            id: "qupath",
            model: GL_MODEL,
            title: () => this.t("formats.qupath"),
            description: () => this.t("formats.qupathDescription"),
            extensions: [".qu.geo.json"],
            contentType: "application/geo+json",
            lossy: () => this.t("formats.qupathLossy"),
            // QuPath keeps a class per object, not a list of classes.
            traits: {presets: false},
            options: {
                addOffset: {type: "checkBox", default: true, label: () => this.t("formats.qupathAddOffset")},
                trimToDefaultPresets: {type: "checkBox", default: true, label: () => this.t("formats.qupathTrim")},
            },
            encode: (model: GLAnnotationModel, fctx: any) => encodeQuPath(model, fctx?.options),
            decode: (data: unknown, fctx: any) => decodeQuPath(data, fctx?.options),
            sniff: (_d: unknown, hint: any) => sniffQuPath(hint?.json),
        });
    }

    /**
     * Offer a format written for the fabric `annotations` module to this one.
     * Its codec keeps speaking that module's native model (`{objects, presets}`
     * of fabric-shaped objects); the conversion to and from this module's model
     * happens around it, and factory lookups it makes are answered without a
     * fabric canvas (see `formats/native-bridge.ts`). Returns the function
     * that unregisters it, or a no-op when the format registry is missing.
     */
    registerNativeFormat(format: NativeFormat): () => void {
        const formats = io()?.formats;
        if (!formats?.register || !format || typeof format.id !== "string") return () => {};
        // With the registry's model adapter installed, registering the codec as it is
        // is enough (and is what a codec registering on the domain directly gets).
        const off = formats.setModelAdapter
            ? formats.register({...format, domain: MODULE_ID})
            : formats.register(bridgeNativeFormat(MODULE_ID, format, this._bridgeDeps()));
        return typeof off === "function" ? off : () => {};
    }

    // ------------------------------------------------------------ per-item persistence

    private _crudBound(resource: "annotation" | "preset"): boolean {
        try {
            return io()?.isEnabled?.(this.uid, `crud:${resource}`) === true;
        } catch {
            return false;
        }
    }

    /** One record in the native (fabric-shaped) item form destinations already understand. */
    private _nativeItem(rec: AnnotationRecord, layer?: GLAnnotationLayer): Record<string, unknown> {
        return encodeNativeObject(rec, {
            presetColor: id => this.presets.byId(id)?.color,
            layer: id => (id && layer ? layer.layers.toRecords().find(l => l.id === id) : undefined),
        });
    }

    /**
     * Declare the `crud:annotation` and `crud:preset` resources. Both are inert
     * until a deployment binds them to a destination (`ENV.client.io.bindings`).
     */
    private _initSync() {
        const define = (this as any).defineResource;
        if (typeof define !== "function") return;
        const requireObject = (item: unknown, what: string) => (!item || typeof item !== "object")
            ? {ok: false, refused: true, reason: `${what} must be an object`} : null;
        const outbox = {
            coalesce: true,
            merge: (prev: any, next: any) => ({...(prev || {}), ...(next || {})}),
            // Pending operations survive a reload; the caps bound what that may store.
            persistOutbox: true,
            persistMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
            deserialize: (raw: unknown) => raw,
        };
        // Preset records are plain JSON; a copy keeps the stored form detached.
        const plain = (item: any) => JSON.parse(JSON.stringify(item ?? null));
        const layerOf = (ctx: any) =>
            this.layerFor(VIEWER_MANAGER.viewers?.find?.((v: any) => v?.uniqueId === ctx?.meta?.viewerId));
        let annotationResource: SyncResource | null = null;
        try {
            annotationResource = define.call(this, {
                ...outbox,
                name: "annotation",
                // The sync hands over records; the wire form is the native,
                // fabric-shaped object destinations already understand. Built here —
                // when a record is written or sent — not once per record in the
                // frame of the edit, which is what lets a change be of any size.
                serialize: (item: any, ctx: any) => (item && typeof item === "object" && typeof item.type === "number"
                    ? {...this._nativeItem(item as AnnotationRecord, layerOf(ctx)), incrementId: item.id}
                    : plain(item)),
                // A record carries its runtime id as `id`; a native patch (an update) as
                // `incrementId`, where `id` is the persisted uid.
                identityOf: (item: any) => String(typeof item?.type === "number"
                    ? (item?.id ?? "") : (item?.incrementId ?? item?.id ?? "")),
                persistMaxEntries: clamp(this.getStaticMeta("crudOutboxMaxEntries"), 100, 1_000_000, 5000),
                validate: (item: unknown, ctx: any) => {
                    // A delete carries no item; an undo/redo replays a payload validated when it was made.
                    if (ctx?.direction === "delete" || ctx?.meta?.fromUndo || ctx?.meta?.fromRedo) return {ok: true};
                    return requireObject(item, "annotation") ?? {ok: true};
                },
            });
            const presetResource = define.call(this, {
                ...outbox,
                name: "preset",
                serialize: plain,
                identityOf: (item: any) => String(item?.presetID ?? ""),
                persistMaxEntries: 1000,
                validate: (item: unknown, ctx: any) =>
                    ctx?.direction === "delete" ? {ok: true} : (requireObject(item, "preset") ?? {ok: true}),
            });
            this._wirePresetSync(presetResource);
        } catch (e) {
            this.log("error", "[annotations-gl] resource declaration failed; per-item persistence is off:", e);
            return;
        }
        this.sync = new AnnotationSync(annotationResource, {
            enabled: () => this._crudBound("annotation"),
            native: (layer, rec) => ({...this._nativeItem(rec, layer as GLAnnotationLayer), incrementId: rec.id}),
            persisted: (layer, id, uid, result) =>
                this.raiseEvent("annotation-persisted", {viewer: layer.viewer, layer, id, uid, result}),
            log: (level, ...args) => this.log(level, ...args),
        });
        this._mirrorPipelineFailures();
    }

    /** Explicit class edits go to `crud:preset`; a refusal puts the class back. */
    private _wirePresetSync(resource: SyncResource) {
        const meta = (kind: string) => ({kind});
        this.presets.hooks = {
            guard: (kind, record) => {
                if (!this._crudBound("preset")) return true;
                try {
                    const r = kind === "update" ? resource.canUpdate(record.presetID, record, meta(kind))
                        : resource.canDelete(record.presetID, meta(kind));
                    return r?.ok !== false;
                } catch (e) {
                    this.log("error", "[annotations-gl] preset guard threw; the change is refused:", e);
                    return false;
                }
            },
            mirror: (kind, record, before) => {
                if (!this._crudBound("preset")) return;
                const options = {
                    skipHistory: true,
                    skipGuards: kind !== "create",
                    inverseApply: () => this.presets.revertSync(record.presetID, kind === "create" ? null : before ?? null),
                    inversePayload: before,
                    meta: meta(kind),
                };
                try {
                    if (kind === "create") resource.create(record, options);
                    else if (kind === "update") resource.update(record.presetID, record, options);
                    else resource.delete(record.presetID, options);
                } catch (e) {
                    this.log("error", `[annotations-gl] dispatch of preset ${kind} failed:`, e);
                }
            },
        };
    }

    /** A destination's late refusal or the rollback it caused, as module events. */
    private _mirrorPipelineFailures() {
        const pipeline = io();
        if (!pipeline?.addHandler) return;
        const mine = (ctx: any) => ctx?.ownerUid === this.uid && ctx?.resourceName === "annotation";
        const describe = (ctx: any, result: unknown) => {
            const id = Number(ctx?.meta?.localId ?? ctx?.itemId);
            const viewer = VIEWER_MANAGER.viewers?.find?.((v: any) => v?.uniqueId === ctx?.meta?.viewerId);
            return {viewer, layer: this.layerFor(viewer), ids: Number.isFinite(id) ? [id] : [], direction: ctx?.direction,
                kind: ctx?.meta?.kind, reason: (result as any)?.userMessage ?? (result as any)?.reason, result};
        };
        pipeline.addHandler("io:refused", (e: any) => {
            if (mine(e?.ctx)) this.raiseEvent("annotation-sync-failed", describe(e.ctx, e.result));
        });
        // An update/delete dropped unsent because the create before it was refused.
        pipeline.addHandler("io:dropped", (e: any) => {
            if (mine(e?.ctx)) this.raiseEvent("annotation-sync-failed", describe(e.ctx, e.result));
        });
        pipeline.addHandler("io:reverted", (e: any) => {
            if (mine(e?.ctx)) this.raiseEvent("annotation-sync-reverted", describe(e.ctx, e.result));
        });
    }

    /**
     * The format bundles travel in when no binding names one. Any format
     * registered on this domain (DICOM SR, ASAP, …); `defaultFormat` in the
     * deployment config, or the fabric engine's `convertors.format` for a
     * deployment configured before the switch. Unknown ids fall back to native.
     */
    defaultFormat(): string {
        const legacy = (this.getStaticMeta("convertors", undefined) as any)?.format;
        const own = this.getStaticMeta("defaultFormat", "native");
        // include.json ships `defaultFormat: "native"`; a fabric-era deployment says it with `convertors.format`.
        const f = own === "native" && typeof legacy === "string" ? legacy : own;
        return typeof f === "string" && io()?.formats?.has?.(MODULE_ID, f) ? f : "native";
    }

    /**
     * A layer's annotations in the native (fabric-shaped) model, as an object —
     * what codecs written for the fabric engine read. Private annotations are
     * left out where the deployment says so (`exportPrivate`).
     */
    toNativeModel(layer: GLAnnotationLayer, ids?: number[]): Record<string, unknown> {
        return nativeModelOf(layer.exportModel(ids, !this.privacyExcludesExport()),
            String(this.getStaticMeta("version", "0.1.0")));
    }

    /**
     * `addHandler` for one viewer: `fn` runs only for events of `options.viewer`'s
     * layer (every viewer without it). Returns the function that removes it.
     */
    on(name: string, fn: (e: any) => void, options: {viewer?: any} = {}): () => void {
        const viewer = options.viewer;
        const handler = viewer ? (e: any) => { if (e?.viewer === viewer) fn(e); } : fn;
        this.addHandler(name, handler);
        return () => this.removeHandler(name, handler);
    }

    /**
     * Encode a layer's annotations. `what` is a list of ids, or
     * `{ids?, objects?, presets?, options?}`: `objects: false` writes the
     * classes alone (all of them, not only the used ones), `presets: false`
     * leaves them out, `options` are the format's own (`formatOptions`).
     * Binary formats come back as bytes.
     */
    async encode(layer: GLAnnotationLayer, format: string,
                 what?: number[] | {ids?: number[]; objects?: boolean; presets?: boolean; options?: Record<string, unknown>}):
        Promise<string | Uint8Array> {
        const o = Array.isArray(what) ? {ids: what} : (what || {});
        const model = layer.exportModel(o.ids, !this.privacyExcludesExport());
        if (o.objects === false) {
            model.objects = [];
            model.presets = this.presets.toRecords();
        }
        const options = {...this.formatOptions(format), ...(o.options || {}), exportsPresets: o.presets !== false};
        const out = await io().formats.encode(MODULE_ID, format, model, {options});
        if (typeof out === "string") return out;
        return io().formats.get?.(MODULE_ID, format)?.binary ? out as Uint8Array : new TextDecoder().decode(out as any);
    }

    private readonly _formatOptions = new Map<string, Record<string, unknown>>();

    /**
     * The options chosen for a format (a copy): those set for every format
     * (`"*"`) under those set for this one. Formats declare what they take in
     * their descriptor's `options`.
     */
    formatOptions(format: string): Record<string, unknown> {
        return {...(this._formatOptions.get("*") || {}), ...(this._formatOptions.get(format) || {})};
    }

    /**
     * Set one option of a format — or, with `"*"`, of every format (a slide's
     * coordinate offset is the same whatever the file type). `undefined` takes
     * it back to the format's default.
     */
    setFormatOption(format: string, name: string, value: unknown) {
        if (typeof name !== "string" || !name || name === "__proto__") return;
        const cur = {...(this._formatOptions.get(format) || {})};
        if (value === undefined) delete cur[name]; else cur[name] = value;
        this._formatOptions.set(format, cur);
    }

    /**
     * Decode a file payload into a layer. `format` names the format, or `"auto"`
     * (default) detects it from the file name and the content; the answer says
     * which one it was. A named format decodes with the options chosen for it.
     */
    async importInto(layer: GLAnnotationLayer, data: unknown, replace: boolean, fileName?: string, format = "auto"):
        Promise<{added: number; skipped: number; format: string}> {
        const {model, format: used} = await io().formats.decode(MODULE_ID, format, data,
            {fileName, options: format === "auto" ? {} : this.formatOptions(format)});
        const m = model as any;
        const added = layer.importModel(m, replace, {format: used, source: fileName ? "file" : "api"});
        return {added, skipped: (m?.skipped ?? 0) + Math.max(0, (m?.objects?.length ?? 0) - added), format: used};
    }

    private async _initIO() {
        await (this as any).initIO({
            bundleScope: "per-viewer-background",
            perViewport: true,
            defaultFormat: () => this.defaultFormat(),
            exportBundle: async (ctx: any) => {
                if (!ctx.viewerId) return undefined;
                const layer = this.layerFor(io().viewerFor(ctx));
                if (!layer) return undefined;
                const format = ctx.format?.id || this.defaultFormat();
                const withPrivate = !this.privacyExcludesExport();
                // A slide split side by side is one bundle: every region viewer's
                // annotations, plus what no region has claimed yet.
                const siblings = this._splitSiblings(layer);
                const parent = layer.splitParent();
                const model = siblings.length > 1 || (parent && this._splitDemux.leftovers(parent).length)
                    ? mergeModels(siblings.map(l => l.exportModel(undefined, withPrivate)),
                        parent ? this._splitDemux.leftovers(parent) : [])
                    : layer.exportModel(undefined, withPrivate);
                return io().formats.encode(MODULE_ID, format, model, {options: ctx.format?.options, io: ctx});
            },
            importBundle: async (ctx: any, data: unknown) => {
                if (!ctx.viewerId) return;
                const layer = this.layerFor(io().viewerFor(ctx));
                if (!layer) return;
                // Slide-aware restore: no payload means "this slide has nothing" — wipe,
                // or the previous slide's annotations stay on screen.
                const parent = layer.splitParent();
                if (data === undefined || data === null || data === "") {
                    if (parent) this._splitDemux.clear(parent);
                    for (const l of this._splitSiblings(layer)) l.clearAll();
                    return;
                }
                const {model, format} = await io().formats.decode(MODULE_ID, ctx.format?.id || "auto", data, {io: ctx});
                if (!parent) {
                    layer.importModel(model as any, true, {format, source: "restore"});
                    return;
                }
                // A split slide: every region viewer claims its share when its crop is known.
                this._splitDemux.stash(parent, model as any, format);
                for (const l of this._splitSiblings(layer)) this.onRegionViewsChanged(l);
            },
        });
    }

    // ------------------------------------------------------------ UI

    private _registerUi() {
        if (this._uiRegistered) return;
        this._uiRegistered = true;
        this._localeReady.then(() => {
            try {
                (globalThis as any).USER_INTERFACE.AppBar.Tools.register(`${MODULE_ID}.panel`, {
                    section: MODULE_ID,
                    sectionTitle: this.t("meta.name"),
                    icon: "ph-polygon",
                    label: this.t("ui.openPanel"),
                    onClick: () => this.openPanel(),
                });
            } catch (e) {
                this.log("warn", "[annotations-gl] tools entry registration failed:", e);
            }
        });
    }

    openPanel(tab?: "tools" | "classes" | "layers" | "list" | "selection" | "data") {
        if (!this._panel) this._panel = new AnnotationsGLPanel(this as any);
        this._panel.open(tab);
    }


    static readonly Shape = Shape;
    /** Base classes for `registerTool` — other elements cannot import them. */
    static readonly Tool = Tool;
    static readonly CreateTool = CreateTool;
    static readonly PathTool = PathTool;
    static readonly DragShapeTool = DragShapeTool;
    /** Screen-space drawing helpers for a tool's `draw()` (`toScreen`, `drawRecord`, `drawHandles`, …). */
    static readonly overlay = overlay;
    /** Pure ring geometry helpers for a kind's `normalize()` (`ellipseRing`, `rectRing`, …). */
    static readonly geometry = geometry;
    /**
     * Brush helpers. Raster: `rasterize`, `traceMask`, `maskToRings`, `applyBrush` (see `brush.ts`).
     * `engines` holds both boolean engines (`vector`, `raster`; see `brush-engine.ts`) and
     * `splitIslands` turns even-odd rings into one-outline shapes.
     */
    static readonly brush = {rasterize, traceMask, maskToRings, applyBrush, engines: BRUSH_ENGINES, splitIslands};
    /** Pixel helpers for tools that read the viewport: `floodFill`, `growRegion`, `alphaMask`, `maskOutlines`, … (see `tools/raster.ts`). */
    static readonly raster = raster;
    /**
     * The fabric engine's object model, without fabric: decoding/encoding of
     * fabric-shaped objects (fabric 5.2 matrix math), the native wire item, and
     * the factory stand-in codecs written for fabric are served by. For code
     * that has to speak that model — the legacy-API layer, a format bridge —
     * and cannot import this module's sources.
     */
    static readonly fabric = Object.freeze({
        decodeFabricGeometry: fabricCompat.decodeFabricGeometry,
        encodeFabricGeometry: fabricCompat.encodeFabricGeometry,
        ownMatrix: fabricCompat.ownMatrix,
        frameOf: fabricCompat.frameOf,
        multiply: fabricCompat.multiply,
        apply: fabricCompat.apply,
        invert: fabricCompat.invert,
        encodeNativeObject,
        decodeNativeItem,
        decodeNative,
        nativeModelOf,
        factoryShim,
        SHAPE_FACTORY_ID,
        FACTORY_ID_SHAPE,
    });
}

// Eager: nothing calls `singletonModule("annotations-gl")` during boot, and the
// layer must attach to viewers as they are created.
addModule(MODULE_ID, AnnotationsGLModule as any, true);

export type {AnnotationsGLModule};
export {GLAnnotationLayer};
