/**
 * `OSDAnnotations` — the fabric engine's module API — served by the WebGL engine.
 *
 * For external plugins written against the old API; local code uses the WebGL
 * API directly. See README.md for what is emulated, what maps with a
 * difference, and what is not available.
 */
import {gl, glStatics, implicitViewer, SHIM_ID, tuning, viewerOf} from "./env";
import {LegacyEventSource} from "./events";
import {AnnotationObjectFactory, BUILTIN_FACTORY_IDS, BuiltinFactory, registerCustomFactory} from "./factories";
import {LOG} from "./log";
import * as Modes from "./modes";
import {lazyObjectList, unwrap} from "./objects";
import {LegacyPreset, LegacyPresetManager, LegacyLayer} from "./presets";
import {LegacyFabricWrapper, LegacyCanvas} from "./wrapper";
import {Convertor, PolygonUtilities, makeMagicWand} from "./convert";

const g = globalThis as any;
const Base: any = g.XOpatModuleSingleton ?? class {
    static instance(this: any) { return this.__self ?? (this.__self = new this()); }
    getStaticMeta(_k: string, d?: any) { return d; }
};

/** Mixes the shim's own event source into the module (its base is the loader's). */
function eventSourceOf(target: any): LegacyEventSource {
    return (target.__events ??= new (class extends LegacyEventSource {
        protected _onListen(name: string) { target._moduleListen(name); }
    })());
}

const ENGINE_EVENTS = ["annotation-create", "annotation-update", "annotation-delete", "annotation-selection-changed",
    "annotation-edit-start", "annotation-edit-end", "annotation-persisted", "import"];
const MODULE_PASSTHROUGH: Record<string, string> = {
    "annotation-sync-failed": "annotation-sync-failed",
    "annotation-sync-reverted": "annotation-sync-reverted",
    "annotation-filter-change": "annotation-filter-change",
    "vocabulary-changed": "preset-vocabulary-changed",
};
const SHIPPED_MODE_IDS = ["AUTO", "CUSTOM", "FREE_FORM_TOOL_ADD", "FREE_FORM_TOOL_REMOVE", "FREE_FORM_TOOL_CORRECT",
    "MAGIC_WAND", "VIEWPORT_SEGMENTATION", "FIXED_AREA", "EDIT_SELECTION"];

export class LegacyOSDAnnotations extends Base {
    /** Which engine provides `OSDAnnotations`: this is the WebGL engine's compatibility layer. */
    static engine = "gl";
    static isLegacyShim = true;
    /** fabric-era factory ids that were retired, and what replaced them. */
    static retiredFactoryAliases: Record<string, string> = {ruler: "line"};
    private static _pendingFactories: any[] = [];

    static resolveFactoryID(id: string): string { return this.retiredFactoryAliases[id] ?? id; }

    /** External factory classes; registered with the engine when the module exists. */
    static registerAnnotationFactory(Class: any, _atRuntime = true) {
        const self = (this as any).__self as LegacyOSDAnnotations | undefined;
        if (self) self._registerFactoryClass(Class);
        else this._pendingFactories.push(Class);
    }

    // ---- static namespace of the old module
    static FabricWrapper = LegacyFabricWrapper;
    static Canvas = LegacyCanvas;
    static PresetManager = LegacyPresetManager;
    static Preset = LegacyPreset;
    static Layer = LegacyLayer;
    static AnnotationObjectFactory = AnnotationObjectFactory;
    static AnnotationState = Modes.AnnotationState;
    static StateAuto = Modes.StateAuto;
    static StateCustomCreate = Modes.StateCustomCreate;
    static StateFreeFormTool = Modes.StateFreeFormTool;
    static StateFreeFormToolAdd = Modes.StateFreeFormToolAdd;
    static StateFreeFormToolRemove = Modes.StateFreeFormToolRemove;
    static StateCorrectionTool = Modes.StateCorrectionTool;
    static StateEditSelection = Modes.StateEditSelection;
    static MagicWand = Modes.MagicWand;
    static ViewportSegmentation = Modes.ViewportSegmentation;
    static FixedAreaMode = Modes.FixedAreaMode;
    static PolygonUtilities = PolygonUtilities;
    static Convertor = Convertor;
    static makeMagicWand = makeMagicWand;
    static freezeHelperInteractivity = (o: any) => o;

    readonly version = "gl";
    readonly session = `gl_${Date.now()}`;
    Modes: Record<string, Modes.AnnotationState>;
    readonly presets: LegacyPresetManager;
    readonly cursor = {isDown: false, mouseTime: 0};
    readonly objectFactories: Record<string, AnnotationObjectFactory> = {};
    /** The viewer a gesture of a legacy mode happens in (set by the mode adapter). */
    _gestureViewer: any = null;

    private readonly _persisted = new Set<string>();
    private _persistedOff: (() => void) | null = null;
    private readonly _factoryOf = {left: "", right: ""};
    private readonly _customTools = new Map<string, () => void>();
    private _translating = false;
    private _offs: (() => void)[] = [];
    private readonly _gates = new Map<string, (o: any) => boolean>();
    private readonly _visualPolicies = new Map<string, (o: any) => any>();
    private readonly _policyOffs = new Map<string, () => void>();
    private _presetSnapshot = new Map<string, string>();
    private _stateSnapshot: Record<string, unknown> = {};
    readonly materializeCap: number;
    readonly eventFanout: number;
    readonly proxyRing: number;

    constructor() {
        super();
        const meta = (k: string, d?: any) => {
            try { return (this as any).getStaticMeta?.(k, d) ?? d; } catch { return d; }
        };
        this.materializeCap = tuning(meta, "materializeCap", 100, 10_000_000, 50_000);
        this.eventFanout = tuning(meta, "eventFanout", 1, 1_000_000, 1000);
        this.proxyRing = tuning(meta, "proxyStrongCache", 0, 100_000, 512);
        LOG.loudDeprecations = meta("logDeprecations", true) !== false;
        this.presets = new LegacyPresetManager(this);
        this.Modes = Modes.builtinModes(this);
        LegacyFabricWrapper.setOwner(this);
        for (const C of (this.constructor as any)._pendingFactories.splice(0)) this._registerFactoryClass(C);
        if (!gl()) LOG.unsupported("OSDAnnotations", "the WebGL annotation engine is not loaded; every call does nothing.");
    }

    // ================================================================ owner contract (wrappers)

    persisted(): ReadonlySet<string> { return this._persisted; }

    exportOptions(): Record<string, unknown> { return this.getExportOptions(); }

    /** First legacy listener: translate engine events from now on. */
    listening() {
        if (this._translating) return;
        const engine = gl();
        if (!engine?.addHandler) return;
        this._translating = true;
        const on = (name: string, fn: (e: any) => void) => {
            engine.addHandler(name, fn);
            this._offs.push(() => engine.removeHandler(name, fn));
        };
        for (const name of ENGINE_EVENTS) {
            on(name, (e: any) => {
                if (!this._owns()) return;
                const w = e?.layer ? LegacyFabricWrapper.existing(e.layer) : undefined;
                if (w) w.translate(name, e);
                if (name === "import") this.raiseEvent("import", {owner: w, options: {format: e.format}, clear: !!e.replace, data: null});
            });
        }
        for (const [from, to] of Object.entries(MODULE_PASSTHROUGH)) on(from, (e: any) => this._owns() && this.raiseEvent(to, e ?? {}));
        on("tool", () => this._owns() && this.raiseEvent("mode-changed", {mode: this.mode}));
        on("preset-select", (e: any) => this._owns() && this.raiseEvent("preset-select",
            {preset: this.presets.view(e?.presetId ?? e?.id), isLeftClick: e?.button !== "secondary"}));
        on("kind-registered", (e: any) => this._owns() && this.raiseEvent("factory-registered", {factory: this.getAnnotationObjectFactory(e?.kind?.id)}));
        for (const name of ["comments-control-clicked", "annotation-more-clicked"]) {
            on(name, (e: any) => {
                if (!this._owns()) return;
                const w = e?.layer ? LegacyFabricWrapper.instance(e.layer.viewer) : undefined;
                this.raiseEvent(name, {...e, object: w?.proxyFor(e.id)});
            });
        }
        on("state", () => this._owns() && this._stateChanged());
        this._stateSnapshot = this._state();
        const reg = engine.presets;
        if (reg?.on) {
            this._presetSnapshot = this._presetState();
            const off = reg.on(() => this._owns() && this._presetsChanged());
            if (typeof off === "function") this._offs.push(off);
        }
    }

    /** Still the page's `OSDAnnotations`? The fabric engine may have taken the global over. */
    private _owns(): boolean {
        if (g.OSDAnnotations === this.constructor || g.OSDAnnotations?.isLegacyShim) return true;
        if (g.OSDAnnotations?.engine === "fabric") {
            LOG.once("unsupported", "fabric-took-over", `[${SHIM_ID}] the fabric engine took over OSDAnnotations; the compatibility layer stood down.`);
            for (const off of this._offs.splice(0)) { try { off(); } catch { /* ignore */ } }
            this._translating = false;
            return false;
        }
        return true;
    }

    _moduleListen(name: string) {
        if (name === "author-annotation-styling-toggle") LOG.unsupported(`event '${name}'`, "the WebGL engine never raises it.");
        this.listening();
    }

    private _state(): Record<string, unknown> {
        const e = gl();
        const s = e?.settings ?? {};
        return {visible: e?.visible, interactive: e?.interactionEnabled, showLabels: s.showLabels, brushPx: s.brushPx,
            fillOpacity: s.fillOpacity, strokePx: s.strokePx, outlineOnly: s.outlineOnly};
    }

    private _stateChanged() {
        const prev = this._stateSnapshot, now = this._state();
        this._stateSnapshot = now;
        if (prev.visible !== now.visible || prev.interactive !== now.interactive) {
            this.raiseEvent("enabled", {isEnabled: now.interactive !== false && now.visible !== false});
            for (const w of LegacyFabricWrapper.instances()) w.raiseEvent("annotations-visibility-changed", {visible: now.visible});
        }
        if (prev.showLabels !== now.showLabels) this.raiseEvent("measurement-labels-visibility", {visible: !!now.showLabels});
        if (prev.brushPx !== now.brushPx) this.raiseEvent("free-form-tool-radius", {radius: now.brushPx});
        if (prev.fillOpacity !== now.fillOpacity || prev.strokePx !== now.strokePx || prev.outlineOnly !== now.outlineOnly) {
            for (const w of LegacyFabricWrapper.instances()) w.raiseEvent("visual-property-changed", {visuals: this.presets.commonAnnotationVisuals});
        }
    }

    private _presetState(): Map<string, string> {
        const out = new Map<string, string>();
        for (const p of gl()?.presets?.all?.() ?? []) out.set(p.presetID, JSON.stringify([p.color, p.factoryID, p.meta]));
        return out;
    }

    private _presetsChanged() {
        const prev = this._presetSnapshot, now = this._presetState();
        this._presetSnapshot = now;
        for (const [id, sig] of now) {
            if (!prev.has(id)) this.raiseEvent("preset-create", {preset: this.presets.view(id)});
            else if (prev.get(id) !== sig) {
                const before = JSON.parse(prev.get(id)!)[2] ?? {}, after = JSON.parse(sig)[2] ?? {};
                for (const k of Object.keys(after)) if (!(k in before)) this.raiseEvent("preset-meta-add", {preset: this.presets.view(id), key: k});
                for (const k of Object.keys(before)) if (!(k in after)) this.raiseEvent("preset-meta-remove", {preset: this.presets.view(id), key: k});
                this.raiseEvent("preset-update", {preset: this.presets.view(id)});
            }
        }
        for (const id of prev.keys()) if (!now.has(id)) this.raiseEvent("preset-delete", {preset: {presetID: id}});
    }

    // ---- events of the module itself (the loader's base is an OpenSeadragon.EventSource; ours wraps it)
    addHandler(name: string, fn: (e: any) => void, userData?: unknown, priority?: number) {
        eventSourceOf(this).addHandler(name, fn, userData, priority);
    }
    addOnceHandler(name: string, fn: (e: any) => void, userData?: unknown, times?: number, priority?: number) {
        eventSourceOf(this).addOnceHandler(name, fn, userData, times, priority);
    }
    removeHandler(name: string, fn: (e: any) => void) { eventSourceOf(this).removeHandler(name, fn); }
    raiseEvent(name: string, payload: Record<string, unknown> = {}) { eventSourceOf(this).raiseEvent(name, payload); }
    raiseEventAwaiting(name: string, payload: Record<string, unknown> = {}) { return eventSourceOf(this).raiseEventAwaiting(name, payload); }
    numberOfHandlers(name: string): number { return eventSourceOf(this).numberOfHandlers(name); }

    // ================================================================ viewers

    getFabric(viewerOrId: any): LegacyFabricWrapper | undefined {
        LOG.deprecated("getFabric(viewer)", "singletonModule(...).layerFor(viewer)");
        return LegacyFabricWrapper.instance(viewerOf(viewerOrId));
    }

    /** The wrapper of the viewer a gesture is in, else of the viewer last worked in. */
    get fabric(): LegacyFabricWrapper | undefined {
        if (!this._gestureViewer) LOG.deprecated("OSDAnnotations.fabric (implicit viewer)", "getFabric(viewer) with the viewer of your event");
        return LegacyFabricWrapper.instance(this._gestureViewer ?? implicitViewer());
    }

    get viewer(): any { return this._gestureViewer ?? implicitViewer(); }
    resolveImplicitViewer(): any { return this.viewer; }
    claimGestureViewer(viewer: any) { this._gestureViewer = viewer; }

    addFabricHandler(name: string, fn: (e: any) => void) {
        LegacyFabricWrapper.broadcastHandler(name, fn);
        this.listening();
    }
    removeFabricHandler(name: string, fn: (e: any) => void) { LegacyFabricWrapper.cancelBroadcast(name, fn); }

    // ================================================================ modes

    /** The mode of the active WebGL tool. */
    get mode(): Modes.AnnotationState {
        const tool = gl()?.toolId ?? "select";
        for (const m of Object.values(this.Modes)) {
            if (m.toolId === tool || Modes.toolIdOfMode(m.getId()) === tool) return m;
        }
        return new Modes.BuiltinState(this, tool, tool);
    }
    set mode(m: Modes.AnnotationState) { this.setMode(m); }

    isModeAuto(): boolean { return (gl()?.toolId ?? "select") === "select"; }

    setMode(mode: Modes.AnnotationState | undefined, _force = false): boolean {
        if (!mode) return false;
        const tool = mode.toolId ?? Modes.toolIdOfMode(mode.getId());
        return !!gl()?.setTool?.(tool);
    }

    setModeById(id: string): boolean {
        const m = Object.values(this.Modes).find(x => x.getId() === id) ?? this.Modes[id];
        return this.setMode(m);
    }

    setModeUsed(id: string) {
        if (!SHIPPED_MODE_IDS.includes(id)) { LOG.unsupported(`setModeUsed('${id}')`); return; }
        // The shipped modes always exist; their keys are the engine's tools' keys.
    }

    setCustomModeUsed(id: string, ModeClass: any) {
        if (Object.prototype.hasOwnProperty.call(this.Modes, id)) {
            throw `The mode ${ModeClass} conflicts with another mode: ${this.Modes[id]._id}`;
        }
        if (!(ModeClass?.prototype instanceof Modes.AnnotationState)) {
            throw `The mode ${ModeClass} does not inherit from OSDAnnotations.AnnotationState`;
        }
        const mode: Modes.AnnotationState = new ModeClass(this);
        this.Modes[id] = mode;
        const Adapter = Modes.modeToolAdapter();
        const engine = gl();
        if (!Adapter || !engine?.registerTool) {
            LOG.unsupported(`setCustomModeUsed('${id}')`, "the WebGL engine is not loaded; the mode cannot run.");
        } else {
            const toolId = Modes.toolIdOfMode(mode.getId());
            const titleKey = `${SHIM_ID}:modes.${toolId}`;
            try { g.$?.i18n?.addResource?.(g.$?.i18n?.language ?? "en", SHIM_ID, `modes.${toolId}`, mode.getDescription() || id); } catch { /* ignore */ }
            const hold = mode.rejects !== Modes.AnnotationState.prototype.rejects;
            const off = engine.registerTool({
                id: toolId, icon: mode.getIcon() || "ph-cursor-click", titleKey, order: 500,
                defaultCombos: mode.defaultKeyCombo ? [mode.defaultKeyCombo] : [], hold,
                create: (host: any) => new Adapter(host, mode, this, toolId),
                controls: () => {
                    const c = mode.customControls?.();
                    if (typeof c === "string" && c) LOG.unsupported(`mode '${id}' customControls() returning HTML text`, "return a Node or a component.");
                    return typeof c === "string" ? undefined : c;
                },
            });
            if (typeof off === "function") this._customTools.set(id, off);
            if ((mode as any).customHtml !== Modes.AnnotationState.prototype.customHtml) {
                LOG.unsupported(`mode '${id}' customHtml()`, "HTML strings are not rendered (no innerHTML); use customControls().");
            }
        }
        this.raiseEvent("custom-mode-added", {id, mode});
    }

    /** History of the active legacy mode's unfinished drawing. */
    getDynamicHistoryDelegate(): any { return this.mode.getHistoryDelegate?.(); }

    setCursors(cursor: string) {
        for (const layer of gl()?.layers?.() ?? []) layer.setCursor?.(cursor);
    }

    setOSDTracking(on: boolean) { this.setMouseOSDInteractive(on); }
    setMouseOSDInteractive(on: boolean, _viewer?: any) {
        const m = this.mode;
        if (m.toolId) {
            LOG.unsupported("setMouseOSDInteractive outside a custom mode", "navigation is a property of the active WebGL tool.");
            return;
        }
        m._navigation = on ? "on" : "zoom";
        for (const layer of gl()?.layers?.() ?? []) {
            const tool = layer.toolById?.(Modes.toolIdOfMode(m.getId()));
            if (tool) tool.navigation = m._navigation;
        }
        this.raiseEvent("osd-interactivity-toggle", {isOSDInteractive: !!on});
    }
    isMouseOSDInteractive(): boolean { return this.mode._navigation === "on" || this.isModeAuto(); }

    // ================================================================ factories

    getAnnotationObjectFactory(id: string): AnnotationObjectFactory | undefined {
        const fid = LegacyOSDAnnotations.resolveFactoryID(String(id ?? ""));
        let f = this.objectFactories[fid];
        if (!f && ((BUILTIN_FACTORY_IDS as readonly string[]).includes(fid) || gl()?.kind?.(fid))) {
            f = this.objectFactories[fid] = new BuiltinFactory(this, this.presets, fid);
        }
        return f;
    }

    get polygonFactory(): AnnotationObjectFactory | undefined { return this.getAnnotationObjectFactory("polygon"); }

    getActiveFactory(isLeftClick = true): AnnotationObjectFactory | undefined {
        const id = this._factoryOf[isLeftClick ? "left" : "right"] || this.presets.getActivePreset(isLeftClick)?.factoryID || "polygon";
        return this.getAnnotationObjectFactory(id);
    }

    setActiveFactory(factory: any, isLeftClick = true) {
        const id = typeof factory === "string" ? factory : factory?.factoryID;
        if (!id) return;
        this._factoryOf[isLeftClick ? "left" : "right"] = id;
        // While a drawing tool is active (fabric's CUSTOM mode), the factory is that tool.
        const current = gl()?.toolId;
        if (isLeftClick && current !== id && (BUILTIN_FACTORY_IDS as readonly string[]).includes(current)) gl()?.setTool?.(id);
        this.raiseEvent("active-factory-change", {factory: this.getAnnotationObjectFactory(id), isLeftClick});
    }

    _registerFactoryClass(Class: any) {
        const probe: any = (() => { try { return new Class(this, this.presets); } catch { return null; } })();
        const id = probe?.factoryID;
        if (typeof id === "string" && (BUILTIN_FACTORY_IDS as readonly string[]).includes(id)) return;
        const f = registerCustomFactory(Class, this, this.presets);
        if (f) {
            this.objectFactories[f.factoryID] = f;
            this.raiseEvent("factory-registered", {factory: f});
        }
    }

    // ================================================================ persisted properties, policies

    registerPersistedProperties(...names: string[]): () => void {
        const fresh = names.flat().filter(n => typeof n === "string" && n && !this._persisted.has(n));
        if (!fresh.length) return () => {};
        for (const n of fresh) this._persisted.add(n);
        this._persistedOff?.();
        const schema = Object.fromEntries(Array.from(this._persisted, n => [n, "json"]));
        try {
            this._persistedOff = gl()?.registerProps?.(SHIM_ID, schema) ?? null;
        } catch (e) {
            LOG.unsupported(`registerPersistedProperties(${fresh.join(", ")})`, String((e as any)?.message ?? e));
        }
        return () => {
            for (const n of fresh) this._persisted.delete(n);
            this._persistedOff?.();
            const rest = Object.fromEntries(Array.from(this._persisted, n => [n, "json"]));
            this._persistedOff = this._persisted.size ? gl()?.registerProps?.(SHIM_ID, rest) ?? null : null;
        };
    }
    get persistedProperties(): string[] { return Array.from(this._persisted); }
    set forceExportsProp(value: string) { this.registerPersistedProperties(value); }
    get forceExportsProp(): string { return Array.from(this._persisted).join(","); }

    /** A predicate per annotation. Runs over a flyweight in batches — never per frame. */
    registerVisibilityGate(ownerId: string, predicate: (o: any) => boolean): () => void {
        if (typeof predicate !== "function") return () => {};
        this._gates.set(ownerId, predicate);
        this.reapplyVisibility();
        this.listening();
        return () => {
            this._gates.delete(ownerId);
            for (const layer of gl()?.layers?.() ?? []) layer.clearFilter?.(`legacy-gate:${ownerId}`);
        };
    }

    annotationPassesVisibilityGates(o: any): boolean {
        for (const fn of this._gates.values()) { try { if (fn(o) === false) return false; } catch { return false; } }
        return true;
    }

    reapplyVisibility() {
        for (const layer of gl()?.layers?.() ?? []) {
            const w = LegacyFabricWrapper.instance(layer.viewer);
            if (!w) continue;
            const ids = layer.idsOf?.() ?? new Uint32Array(0);
            if (ids.length > this.materializeCap) LOG.perf("visibility gates", `judged ${ids.length} annotations one by one; use layer.setVisible(ids, visible, owner) instead.`);
            for (const [owner, fn] of this._gates) {
                const hide: number[] = [], show: number[] = [];
                for (let i = 0; i < ids.length; i++) {
                    let pass = true;
                    try { pass = fn(w.proxyFor(ids[i])) !== false; } catch { pass = false; }
                    (pass ? show : hide).push(ids[i]);
                }
                if (show.length) layer.setVisible(show, true, `legacy-gate:${owner}`);
                if (hide.length) layer.setVisible(hide, false, `legacy-gate:${owner}`);
            }
        }
    }

    registerLockPolicy(ownerId: string, policy: (o: any, state: any) => any): () => void {
        const engine = gl();
        if (!engine?.registerLockPolicy || typeof policy !== "function") return () => {};
        return engine.registerLockPolicy(ownerId, (rec: any, state: any) => {
            const w = rec?.id !== undefined ? engine.locate?.(rec.id) : undefined;
            const obj = w ? LegacyFabricWrapper.instance(w.layer.viewer)?.proxyFor(rec.id) : rec;
            try { return policy(obj, state); } catch { return {locked: true, mutable: false}; }
        });
    }

    getAnnotationLockState(o: any): any {
        const l = unwrap(o);
        return l?.boundHost && l.boundId !== undefined ? l.boundHost.layer.lockStateOf(l.boundId) : null;
    }

    registerVisualPolicy(ownerId: string, policy: (o: any) => any): () => void {
        if (typeof policy !== "function") return () => {};
        this._visualPolicies.set(ownerId, policy);
        this.reapplyVisuals();
        return () => { this._visualPolicies.delete(ownerId); this.reapplyVisuals(); };
    }

    resolveAnnotationVisuals(o: any): Record<string, unknown> {
        let out: Record<string, unknown> = {};
        for (const fn of this._visualPolicies.values()) { try { out = {...out, ...(fn(o) || {})}; } catch { /* ignore */ } }
        return out;
    }

    reapplyVisuals() {
        for (const layer of gl()?.layers?.() ?? []) {
            const w = LegacyFabricWrapper.instance(layer.viewer);
            if (!w) continue;
            const ids = layer.idsOf?.() ?? new Uint32Array(0);
            const n = Math.min(ids.length, this.materializeCap);
            if (ids.length > n) LOG.perf("visual policies", `applied to the first ${n} of ${ids.length} annotations; use defineStyle + layer.setStyle.`);
            for (let i = 0; i < n; i++) {
                const p = w.proxyFor(ids[i]);
                const v = this.resolveAnnotationVisuals(p);
                for (const k of ["fill", "stroke", "opacity", "strokeWidth", "strokeDashArray"]) if (v[k] !== undefined) p[k] = v[k];
            }
        }
    }

    updateSingleAnnotationVisuals(o: any) {
        const v = this.resolveAnnotationVisuals(o);
        for (const k of ["fill", "stroke", "opacity", "strokeWidth", "strokeDashArray"]) if (v[k] !== undefined) o[k] = v[k];
    }

    registerPrivacyProvider(ownerId: string): () => void { return gl()?.registerPrivacyProvider?.(ownerId) ?? (() => {}); }
    isPrivacySupported(): boolean { return !!gl()?.isPrivacySupported?.(); }
    getPrivacyExcludesExport(): boolean { return !!gl()?.privacyExcludesExport?.(); }

    // ================================================================ filters, export options

    getAnnotationFilters(): any[] { return gl()?.getFilters?.() ?? []; }
    setAnnotationFilters(filters: any[] = []): any[] { return gl()?.setFilters?.(filters) ?? []; }
    addAnnotationFilter(f: any): any[] { return gl()?.addFilter?.(f) ?? []; }
    removeAnnotationFilter(id: string): any[] { return gl()?.removeFilter?.(id) ?? []; }
    clearAnnotationFilters() { gl()?.clearFilters?.(); }
    describeAnnotationFilter(f: any): {id: string; text: string} {
        return {id: String(f?.id ?? ""), text: gl()?.describeFilter?.(f) ?? String(f?.id ?? "")};
    }
    getAnnotationFilterDisplayName(f: any): string { return this.describeAnnotationFilter(f).text; }
    isAnnotationFilteredOut(o: any): boolean {
        const l = unwrap(o);
        return !!l?.boundHost && l.boundId !== undefined && !!l.boundHost.layer.isFiltered(l.boundId);
    }
    annotationMatchesFilters(o: any): boolean { return !this.isAnnotationFilteredOut(o); }
    getAvailableAnnotationFilterValues(viewerOrId?: any): any {
        const layer = gl()?.layerFor?.(viewerOf(viewerOrId) ?? implicitViewer());
        const v = layer?.availableFilterValues?.() ?? {};
        return {instanceId: [], author: v.authors ?? [], presetName: v.presets ?? [], factoryType: v.kinds ?? []};
    }

    getExportOptions(): Record<string, unknown> { return gl()?.formatOptions?.("*") ?? {}; }
    setIOOption(name: string, value: unknown) { gl()?.setFormatOption?.("*", name, value); }
    setFormatOption(format: string, name: string, value: unknown) { gl()?.setFormatOption?.(format, name, value); }
    getFormatOptions(format: string): Record<string, unknown> { return gl()?.formatOptions?.(format) ?? {}; }
    get defaultFormat(): string { return gl()?.defaultFormat?.() ?? "native"; }
    getFormatSuffix(format: string): string { return Convertor.getSuffix(format); }

    /** Ask whoever saves annotations to save; throws when nobody does. */
    async requestExport(...args: unknown[]): Promise<unknown> {
        let handled = false;
        let result: unknown;
        await this.raiseEventAwaiting("save-annotations", {
            args, setHandled: (r?: unknown) => { handled = true; result = r; },
        });
        if (!handled) throw "No handler for save-annotations.";
        return result;
    }

    // ================================================================ display, interaction, labels, snap

    enableInteraction(on: boolean) { gl()?.setInteractionEnabled?.(!!on); }
    get disabledInteraction(): boolean { return gl()?.interactionEnabled === false; }
    enableAnnotations(on: boolean) { gl()?.setVisible?.(!!on); }

    getAnnotationCommonVisualProperty(name: string): unknown {
        const s = gl()?.settings ?? {};
        if (name === "opacity") return s.fillOpacity;
        if (name === "strokeWidth" || name === "originalStrokeWidth") return s.strokePx;
        return (s as any)[name];
    }
    setAnnotationCommonVisualProperty(name: string, value: unknown) {
        const patch: Record<string, unknown> = {};
        if (name === "opacity") patch.fillOpacity = value;
        else if (name === "strokeWidth" || name === "originalStrokeWidth") patch.strokePx = value;
        else if (name in (gl()?.settings ?? {})) patch[name] = value;
        else { LOG.unsupported(`setAnnotationCommonVisualProperty('${name}')`); return; }
        gl()?.updateSettings?.(patch);
    }

    getCommentsEnabled(): boolean { return gl()?.settings?.commentsEnabled !== false; }
    get commentsEnabled(): boolean { return this.getCommentsEnabled(); }
    setCommentsEnabled(on: boolean) { gl()?.updateSettings?.({commentsEnabled: !!on}); }
    getMeasurementLabelsVisible(): boolean { return gl()?.settings?.showLabels !== false; }
    setMeasurementLabelsVisible(on: boolean) { gl()?.updateSettings?.({showLabels: !!on}); }

    private _ref(o: any): {layer: any; id: number} | null {
        const l = unwrap(o);
        return l?.boundHost && l.boundId !== undefined ? {layer: l.boundHost.layer, id: l.boundId} : null;
    }
    getAnnotationLabel(o: any): string { const r = this._ref(o); return r ? r.layer.labelOf(r.id)?.text ?? "" : ""; }
    getMeasurementLabel(o: any): string {
        const r = this._ref(o);
        const rec = r ? r.layer.get(r.id) : null;
        return rec ? r!.layer.measure(rec) : "";
    }
    invalidateAnnotationLabel(o: any) { const r = this._ref(o); if (r) r.layer.invalidateLabels?.([r.id]); }
    getLabelTint(o: any): {fill?: string; stroke?: string} {
        const c = unwrap(o)?.read("color") as string | undefined;
        return {fill: c, stroke: c};
    }

    getSnap(): {enabled: boolean; radiusPx: number} {
        const s = gl()?.settings ?? {};
        return {enabled: !!s.snapEnabled, radiusPx: s.snapPx ?? 10};
    }
    setSnap(enabled: boolean, radiusPx?: number) {
        gl()?.updateSettings?.({snapEnabled: !!enabled, ...(Number.isFinite(radiusPx) ? {snapPx: radiusPx} : {})});
    }

    // per-author styling is not ported
    setAuthorGetter(_fn: unknown) { LOG.unsupported("setAuthorGetter", "authors come from the logged-in user."); }
    getAuthorsConfig(): Record<string, unknown> { LOG.unsupported("per-author styling"); return {}; }
    setAuthorsConfig(_c: unknown) { LOG.unsupported("per-author styling"); }
    getAuthorConfig(_id: unknown): Record<string, unknown> { LOG.unsupported("per-author styling"); return {}; }
    setAuthorConfig(_id: unknown, _c: unknown) { LOG.unsupported("per-author styling"); }
    updateAuthorBorderColor() { LOG.unsupported("per-author styling"); }
    updateAuthorBorderDashing() { LOG.unsupported("per-author styling"); }
    updateAuthorIgnoreCustomStyling() { LOG.unsupported("per-author styling"); }
    toggleStrokeStyling(_on: boolean) { LOG.unsupported("per-author styling"); }
    toggleAuthorShown(authorId: string, shown: boolean) {
        const id = `legacy-author:${authorId}`;
        if (shown) gl()?.removeFilter?.(id);
        else LOG.unsupported("toggleAuthorShown(hide)", "use an author filter (setAnnotationFilters) instead.");
    }
    generateRandomColor(): string { return this.presets.randomColorHexString(); }

    // ---- edit-selection mode
    isEditSelectionModeActive(): boolean { return gl()?.toolId === "edit"; }
    hasOngoingEdit(): boolean { return (gl()?.layers?.() ?? []).some((l: any) => l.isEditing); }
    finishSelectionEdit(_cancelOnly = false) { for (const l of gl()?.layers?.() ?? []) if (l.isEditing) l.handleKey("Escape"); }
    getEditedFabricInstances(): LegacyFabricWrapper[] {
        return (gl()?.layers?.() ?? []).filter((l: any) => l.isEditing).map((l: any) => LegacyFabricWrapper.instance(l.viewer)!).filter(Boolean);
    }
    getEditedObject(): any { return this.getEditedFabricInstances()[0]?.getEditedObject(); }
    getSelectedEditableObject(): any { return this.fabric?.getSelectedAnnotations?.()[0]; }
    startEditModeForObject(o: any) { const r = this._ref(o); if (r) r.layer.edit(r.id); }

    isAnnotation(o: any): boolean { const l = unwrap(o); return !!l && !l.tombstone; }
    serializeAnnotation(o: any): Record<string, unknown> {
        const l = unwrap(o);
        return l ? l.toObject() : {...(o || {})};
    }
    checkAnnotation(o: any) { return o; }

    /** Every annotation of every viewer, as one lazy list. */
    allAnnotations(): any {
        const layers: any[] = gl()?.layers?.() ?? [];
        const ids = () => {
            let total = 0;
            for (const l of layers) total += l.count;
            const out = new Uint32Array(total);
            let at = 0;
            for (const l of layers) { const a = l.idsOf(); out.set(a, at); at += a.length; }
            return out;
        };
        return lazyObjectList(ids, id => {
            const hit = gl()?.locate?.(id);
            return hit ? LegacyFabricWrapper.instance(hit.layer.viewer)?.proxyFor(id) : undefined;
        }, this.materializeCap, "allAnnotations()");
    }

    integrateWithPlugin(id: string, fn?: (p: any) => void): boolean {
        const p = g.plugin?.(id);
        if (p) { fn?.(p); return true; }
        return false;
    }
}

/**
 * Fabric names old code calls on `singletonModule("annotations")` — after the
 * engine switch that is the WebGL module. Each name the WebGL module does not
 * define itself is forwarded to `OSDAnnotations.instance()` (non-enumerable).
 * Names both define (`presets`, `addHandler`, …) stay the WebGL module's.
 */
export const FORWARDED_NAMES = ["getFabric", "fabric", "addFabricHandler", "removeFabricHandler", "setMode", "setModeById",
    "Modes", "mode", "getAnnotationObjectFactory", "setCustomModeUsed", "setModeUsed", "getActiveFactory",
    "setActiveFactory", "isModeAuto", "polygonFactory", "registerVisibilityGate", "reapplyVisibility",
    "registerPersistedProperties", "forceExportsProp", "registerVisualPolicy", "reapplyVisuals",
    "getAnnotationFilters", "setAnnotationFilters", "clearAnnotationFilters", "getExportOptions", "requestExport",
    "enableInteraction", "enableAnnotations", "getAnnotationLockState", "isAnnotation", "serializeAnnotation",
    "objectFactories", "cursor", "setCursors", "setMouseOSDInteractive", "setOSDTracking", "getCommentsEnabled",
    "getSnap", "setSnap", "getPrivacyExcludesExport", "integrateWithPlugin"] as const;

export function installForwarders(engine: any, shim: () => any): string[] {
    if (!engine || engine.__legacyForwarders) return [];
    const installed: string[] = [];
    for (const name of FORWARDED_NAMES) {
        if (name in engine) continue;
        Object.defineProperty(engine, name, {
            configurable: true, enumerable: false,
            get() {
                const s = shim();
                const v = s?.[name];
                return typeof v === "function" ? v.bind(s) : v;
            },
            set(value: unknown) {
                const s = shim();
                if (s) s[name] = value;
            },
        });
        installed.push(name);
    }
    Object.defineProperty(engine, "__legacyForwarders", {value: installed, enumerable: false});
    return installed;
}

export {glStatics};
