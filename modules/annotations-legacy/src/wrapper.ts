/**
 * `OSDAnnotations.FabricWrapper` — one per viewer — and its `canvas`, over the
 * WebGL layer of that viewer.
 *
 * The wrapper is made when old code asks for it (`getFabric(viewer)`), never
 * for every viewer up front. Ids it hands out as `incrementId` are the engine's
 * runtime ids, unique across the page.
 */
import {gl, glStatics} from "./env";
import {LegacyEventSource, VIEWER_EVENTS, NEVER_RAISED} from "./events";
import {LOG} from "./log";
import {LegacyAnnotation, ProxyCache, lazyObjectList, makeProxy, unwrap} from "./objects";
import type {ObjectHost} from "./objects";
import {LegacyLayer} from "./presets";
import {nativeOf} from "./factories";

export interface WrapperOwner {
    readonly materializeCap: number;
    readonly eventFanout: number;
    readonly proxyRing: number;
    persisted(): ReadonlySet<string>;
    /** A wrapper got its first listener: start translating engine events. */
    listening(): void;
    exportOptions(): Record<string, unknown>;
}

const BULK_HISTORY_LIMIT = 50_000;
const LAYER_EVENTS = new Set(["layer-added", "layer-removed", "active-layer-changed", "layer-visibility-changed", "layer-selection-changed"]);

export class LegacyFabricWrapper extends LegacyEventSource implements ObjectHost {
    private static _byLayer = new Map<any, LegacyFabricWrapper>();
    private static _owner: WrapperOwner | null = null;
    /** Handlers added to every wrapper, also to those made later. */
    private static _broadcast = new Map<string, Set<(e: any) => void>>();

    static setOwner(owner: WrapperOwner | null) { this._owner = owner; }

    /** The wrapper of a viewer's layer (made on first request), or undefined without one. */
    static instance(viewer: any): LegacyFabricWrapper | undefined {
        const layer = gl()?.layerFor?.(viewer);
        if (!layer || !this._owner) return undefined;
        let w = this._byLayer.get(layer);
        if (!w) {
            w = new LegacyFabricWrapper(layer, this._owner);
            this._byLayer.set(layer, w);
            for (const [name, fns] of this._broadcast) for (const fn of fns) w.addHandler(name, fn);
        }
        return w;
    }

    /** A wrapper only if one was made (events never create wrappers). */
    static existing(layer: any): LegacyFabricWrapper | undefined {
        return this._byLayer.get(layer);
    }

    static instances(): LegacyFabricWrapper[] {
        const out: LegacyFabricWrapper[] = [];
        for (const layer of gl()?.layers?.() ?? []) {
            const w = this.instance(layer.viewer);
            if (w) out.push(w);
        }
        return out;
    }

    static broadcastHandler(name: string, fn: (e: any) => void) {
        if (typeof fn !== "function") return;
        let set = this._broadcast.get(name);
        if (!set) this._broadcast.set(name, set = new Set());
        if (set.has(fn)) return;
        set.add(fn);
        // Existing wrappers get it now; wrappers made from here on take it from the set.
        for (const w of this._byLayer.values()) w.addHandler(name, fn);
        this.instances();
    }

    static cancelBroadcast(name: string, fn: (e: any) => void) {
        this._broadcast.get(name)?.delete(fn);
        for (const w of this._byLayer.values()) w.removeHandler(name, fn);
    }

    static detach(layer: any) {
        this._byLayer.delete(layer);
    }

    static resetForTests() {
        this._byLayer.clear();
        this._broadcast.clear();
    }

    readonly cache: ProxyCache;
    epoch = 0;
    readonly canvas: LegacyCanvas;
    private _selection: Uint32Array = new Uint32Array(0);
    private _layerViews = new Map<string, LegacyLayer>();

    private constructor(readonly layer: any, private readonly _owner: WrapperOwner) {
        super();
        this.cache = new ProxyCache(_owner.proxyRing);
        this.canvas = new LegacyCanvas(this);
    }

    get engine(): any { return gl(); }
    get viewer(): any { return this.layer.viewer; }
    get module(): any { return (globalThis as any).OSDAnnotations?.instance?.(); }

    protected _onListen(name: string) {
        if (NEVER_RAISED.has(name)) LOG.unsupported(`event '${name}'`, "the WebGL engine never raises it.");
        else if (!VIEWER_EVENTS.has(name)) LOG.once("unsupported", `event:${name}`, `[annotations-legacy] '${name}' is not a FabricWrapper event; the handler will not be called by the engine.`);
        if (name === "annotation-selection-changed") this._selection = Uint32Array.from(this.layer.selectedIds());
        if (LAYER_EVENTS.has(name)) this._watchLayers();
        this._owner.listening();
    }

    private _layerState: Map<string, {visible: boolean}> | null = null;
    private _activeLayer: string | undefined;
    private _selectedLayers = "";

    /** Layer registry changes → layer-added / -removed / active-layer-changed / … (layers are few). */
    private _watchLayers() {
        const reg = this.layer.layers;
        if (this._layerState || !reg?.on) return;
        const snap = () => new Map<string, {visible: boolean}>((reg.ordered?.() ?? []).map((l: any) => [l.id, {visible: l.visible !== false}]));
        this._layerState = snap();
        this._activeLayer = reg.activeId;
        this._selectedLayers = (reg.selected?.() ?? []).join("|");
        reg.on(() => {
            const prev = this._layerState!, now = snap();
            this._layerState = now;
            for (const [id, l] of now) {
                const was = prev.get(id);
                if (!was) this.raiseEvent("layer-added", {layer: this.getLayer(id)});
                else if (was.visible !== l.visible) this.raiseEvent("layer-visibility-changed", {layer: this.getLayer(id), visible: l.visible});
            }
            for (const id of prev.keys()) if (!now.has(id)) this.raiseEvent("layer-removed", {layer: {id}});
            if (reg.activeId !== this._activeLayer) {
                this._activeLayer = reg.activeId;
                this.raiseEvent("active-layer-changed", {layer: this.getActiveLayer()});
            }
            const sel = (reg.selected?.() ?? []).join("|");
            if (sel !== this._selectedLayers) {
                this._selectedLayers = sel;
                this.raiseEvent("layer-selection-changed", {layers: this.getSelectedLayers()});
            }
        });
    }

    persisted(): ReadonlySet<string> { return this._owner.persisted(); }

    proxyFor(id: number): any {
        return this.cache.get(id, () => {
            const o = new LegacyAnnotation(this, id, null);
            makeProxy(o);
            return o;
        }).proxy;
    }

    bound(obj: LegacyAnnotation) {
        if (obj.boundId !== undefined) this.cache.put(obj.boundId, obj);
    }

    /** The proxy of an id, the last state of a deleted one when the event knows it. */
    private _objectOf(id: number, previous?: (id: number) => any): any {
        const hit = this.cache.peek(id);
        if (hit) {
            if (previous && !this.layer.get(id)) hit.kill(previous(id));
            return hit.proxy;
        }
        const prev = previous?.(id);
        if (prev && !this.layer.get(id)) {
            const o = new LegacyAnnotation(this, id, null);
            makeProxy(o);
            o.kill(prev);
            return o.proxy;
        }
        return this.proxyFor(id);
    }

    private _list(ids: ArrayLike<number> | (() => ArrayLike<number>), label: string): any {
        const src = typeof ids === "function" ? ids : () => ids;
        return lazyObjectList(src, id => this._objectOf(id), this._owner.materializeCap, label);
    }

    /** Every annotation of a layer, as the old object list. */
    objectsOfLayer(layerId: string): any {
        return this._list(() => this.layer.idsOf({layerId}), "layer.getObjects()");
    }

    // ================================================================ engine → legacy events

    /** One engine event of this wrapper's layer. */
    translate(name: string, e: any) {
        if (name === "annotation-create" || name === "annotation-update" || name === "annotation-delete") this.epoch++;
        switch (name) {
            case "annotation-create": return this._created(e);
            case "annotation-delete": return this._deleted(e);
            case "annotation-update": return this._updated(e);
            case "annotation-selection-changed": return this._selectionChanged(e);
            case "annotation-edit-start": return this._edit("annotation-edit", e);
            case "annotation-edit-end": return this._edit("annotation-edit-end", e);
            case "annotation-persisted":
                if (this.hasListeners("annotation-persisted")) {
                    this.raiseEvent("annotation-persisted", {object: this._objectOf(e.id), id: e.uid, result: e.result});
                }
                return;
            case "import":
                this.epoch++;
                this.raiseEvent("annotation-loaded", {viewer: this.viewer, clear: !!e.replace, reason: "import", bulk: true});
                return;
        }
    }

    private _created(e: any) {
        const fan = this._owner.eventFanout;
        if (e.ids && e.origin !== "load" && e.ids.length <= fan) {
            if (!this.hasListeners("annotation-create")) return;
            for (const id of e.ids) this.raiseEvent("annotation-create", {object: this._objectOf(id)});
            return;
        }
        this.raiseEvent("annotation-loaded", {
            viewer: this.viewer, bulk: true, count: e.count,
            reason: e.origin === "load" ? "load-objects" : "bulk-add",
            objects: e.ids ? this._list(Array.from(e.ids), "annotation-loaded.objects") : undefined,
        });
    }

    private _deleted(e: any) {
        const fan = this._owner.eventFanout;
        if (e.ids && e.ids.length <= fan) {
            for (const id of e.ids) {
                const obj = this._objectOf(id, e.previous);
                this.cache.forget(id);
                if (this.hasListeners("annotation-delete")) this.raiseEvent("annotation-delete", {object: obj});
            }
            return;
        }
        this.raiseEvent("layer-objects-changed", {layerId: null, kind: "delete", count: e.count});
    }

    private _updated(e: any) {
        if (!e.ids) {
            this.raiseEvent("layer-objects-changed", {layerId: null, kind: "update", count: e.count});
            return;
        }
        if (e.ids.length > this._owner.eventFanout) {
            this.raiseEvent("layer-objects-changed", {layerId: null, kind: "update", count: e.count});
            return;
        }
        for (const id of e.ids) {
            const before = e.previous?.(id) ?? null;
            const after = this.layer.get(id);
            if (!after) continue;
            const object = this._objectOf(id);
            if (e.kind === "geometry") {
                if (this.hasListeners("annotation-replace")) {
                    const prev = new LegacyAnnotation(this, id, null);
                    makeProxy(prev);
                    prev.kill(before ?? after);
                    this.raiseEvent("annotation-replace", {previous: prev.proxy, next: object});
                }
                continue;
            }
            if (!before) continue;
            if (before.presetId !== after.presetId) {
                this.raiseEvent("annotation-preset-change", {object, presetID: after.presetId, oldPresetID: before.presetId});
            }
            if (!!before.private !== !!after.private) this.raiseEvent("annotation-set-private", {object, private: !!after.private});
            if (!!before.readOnly !== !!after.readOnly) this.raiseEvent("annotation-readonly-change", {object, readOnly: !!after.readOnly});
            if (!!before.locked !== !!after.locked) {
                this.raiseEvent("annotation-lock-change", {object, locked: !!after.locked, state: this.layer.lockStateOf?.(id)});
            }
            if (before.layerId !== after.layerId) {
                this.raiseEvent("layer-objects-changed", {layerId: after.layerId ?? null, kind: "move"});
            }
            const bc = before.comments || [], ac = after.comments || [];
            if (bc !== ac) {
                const was = new Map(bc.map((c: any) => [c.id, c]));
                for (const c of ac) {
                    const old: any = was.get(c.id);
                    if (!old) this.raiseEvent("annotation-add-comment", {object, comment: c});
                    else if (!old.removed && c.removed) this.raiseEvent("annotation-delete-comment", {object, commentId: c.id});
                }
            }
        }
    }

    private _selectionChanged(e: any) {
        if (!this.hasListeners("annotation-selection-changed")) return;
        const now = Uint32Array.from(this.layer.selectedIds()).sort();
        const before = this._selection;
        this._selection = now;
        const selected: number[] = [], deselected: number[] = [];
        let i = 0, j = 0;
        while (i < now.length || j < before.length) {
            if (j >= before.length || (i < now.length && now[i] < before[j])) selected.push(now[i++]);
            else if (i >= now.length || before[j] < now[i]) deselected.push(before[j++]);
            else { i++; j++; }
        }
        if (!selected.length && !deselected.length) return;
        this.raiseEvent("annotation-selection-changed", {
            selected: this._list(selected, "annotation-selection-changed.selected"),
            deselected: this._list(deselected, "annotation-selection-changed.deselected"),
            fromCanvas: !!e.fromCanvas,
        });
        const mode = this.module?.mode;
        if (mode && typeof mode.objectSelected === "function") {
            try {
                for (const id of selected.slice(0, 50)) mode.objectSelected(null, this._objectOf(id));
                for (const id of deselected.slice(0, 50)) mode.objectDeselected(null, this._objectOf(id));
            } catch { /* a mode's own business */ }
        }
    }

    private _edit(name: string, e: any) {
        const ids: number[] = e.ids ?? (e.id !== undefined ? [e.id] : []);
        for (const id of ids.slice(0, this._owner.eventFanout)) this.raiseEvent(name, {object: this._objectOf(id)});
    }

    // ================================================================ export / import

    toModel(options: Record<string, unknown> = {}, withAnnotations = true, withPresets = true): any {
        const engine = this.engine;
        const ids = Array.isArray(options.ids) ? options.ids as number[] : undefined;
        if (withAnnotations && !ids && this.layer.count > this._owner.materializeCap) {
            LOG.perf("FabricWrapper.toModel", `serializes all ${this.layer.count} annotations; prefer the engine's encode().`);
        }
        const model: any = engine?.toNativeModel ? engine.toNativeModel(this.layer, ids)
            : glStatics().fabric?.nativeModelOf?.(this.layer.exportModel(ids), "0");
        if (!withAnnotations) model.objects = [];
        if (!withPresets) delete model.presets;
        return model;
    }

    toObject(...args: any[]) { return this.toModel(...args); }

    async export(options: Record<string, unknown> = {}, withAnnotations = true, withPresets = true): Promise<any> {
        const format = (options.format as string) || this.engine?.defaultFormat?.() || "native";
        const out = await this.engine.encode(this.layer, format, {objects: withAnnotations, presets: withPresets,
            options: options as Record<string, unknown>});
        this.raiseEvent("export", {format, data: out});
        return out;
    }

    async exportPartial(options: Record<string, unknown> = {}, withAnnotations = true, withPresets = true): Promise<any> {
        const r = await this.export(options, withAnnotations, withPresets);
        this.raiseEvent("export-partial", {format: options.format, data: r});
        return r;
    }

    async import(data: unknown, options: Record<string, any> = {}, clear = false): Promise<boolean> {
        if (options.presetMode && options.presetMode !== "replace" && options.presetMode !== "merge") {
            LOG.unsupported(`FabricWrapper.import presetMode '${options.presetMode}'`, "classes merge by id.");
        }
        const r = await this.engine.importInto(this.layer, data, !!clear, options.filename, options.format || "auto");
        options.format = r.format;
        return r.added > 0;
    }

    /** `objects` are fabric-shaped records. With `recordHistory` false they are loaded, not added. */
    async loadObjects(input: {objects?: unknown[]}, clear = false, _inheritSession = true, recordHistory = true): Promise<void> {
        if (!input || !Array.isArray(input.objects)) throw "Annotations object must have 'objects' key with the annotation data.";
        const F = glStatics().fabric;
        const recs = input.objects.map(o => F.decodeNativeItem(nativeOf(o))).filter(Boolean);
        if (clear) this.layer.clearAll();
        if (recordHistory) this.layer.add(recs);
        else this.layer.load(recs);
        await this.layer.whenSettled?.();
    }

    rerender() { this.layer.requestRender(); }
    whenSettled(): Promise<void> { return this.layer.whenSettled?.() ?? Promise.resolve(); }

    // ================================================================ annotations

    isAnnotation(o: any): boolean {
        const l = unwrap(o);
        return !!l && !l.tombstone;
    }

    findObjectOnCanvasByIncrementId(id: number): any {
        const n = Number(id);
        return Number.isFinite(n) && this.layer.get(n) ? this.proxyFor(n) : undefined;
    }

    /** Bind a detached object, or decode a plain one, and add it. Returns the object. */
    addAnnotation(annotation: any, _raise = true): any {
        const legacy = unwrap(annotation);
        if (legacy && !legacy.detached) return annotation;
        const native = nativeOf(annotation);
        const rec = glStatics().fabric?.decodeNativeItem?.(native);
        if (!rec) {
            LOG.unsupported("FabricWrapper.addAnnotation", "the object does not describe a shape the engine knows.");
            return undefined;
        }
        if (native.presetID && !rec.presetId) rec.presetId = native.presetID;
        const [id] = this.layer.add([rec]);
        if (id === undefined) return undefined;
        if (legacy) { legacy.bind(this, id); return annotation; }
        return this.proxyFor(id);
    }

    addAnnotationsBulk(list: any[], options: {history?: boolean} = {}): any[] {
        const F = glStatics().fabric;
        const recs = (Array.isArray(list) ? list : []).map(o => F.decodeNativeItem(nativeOf(o))).filter(Boolean);
        const ids: number[] = options.history === false || recs.length > BULK_HISTORY_LIMIT ? this.layer.load(recs) : this.layer.add(recs);
        list.forEach((o, i) => { const l = unwrap(o); if (l?.detached && ids[i] !== undefined) l.bind(this, ids[i]); });
        this.raiseEvent("annotation-loaded", {viewer: this.viewer, bulk: true, reason: "bulk-add", count: ids.length});
        return ids.map(id => this.proxyFor(id));
    }

    /** fabric replaced the object; here the annotation is updated in place and keeps its id. */
    replaceAnnotation(previous: any, next: any, _updateHistory = true): any {
        const id = unwrap(previous)?.boundId;
        if (id === undefined) return this.addAnnotation(next);
        const F = glStatics().fabric;
        const rec = F.decodeNativeItem(nativeOf(next));
        if (!rec) return undefined;
        const cur = this.layer.get(id);
        this.layer.update(id, {type: rec.type, rings: rec.rings, params: rec.params,
            presetId: rec.presetId || cur?.presetId, meta: rec.meta ?? cur?.meta});
        const l = unwrap(next);
        if (l?.detached) l.bind(this, id);
        return this.proxyFor(id);
    }

    private _ids(o: any): number[] {
        const list = Array.isArray(o) ? o : o === undefined || o === null ? [] : [o];
        const out: number[] = [];
        for (const x of list) {
            const id = typeof x === "number" ? x : unwrap(x)?.boundId ?? (typeof x?.incrementId === "number" ? x.incrementId : undefined);
            if (id !== undefined && this.layer.get(id)) out.push(id);
        }
        return out;
    }

    deleteAnnotation(o: any): boolean { const ids = this._ids(o); if (ids.length) this.layer.remove(ids); return ids.length > 0; }
    deleteObject(o: any) { return this.deleteAnnotation(o); }
    deleteSelection() { this.layer.removeSelection(); }
    removeActiveObject() { this.layer.removeSelection(); }
    deleteAllAnnotations() { this.layer.clearAll(); }
    dropAnnotations(list: any) { return this.layer.evict(this._ids(list)); }
    changeAnnotationPreset(o: any, presetID: string) {
        const ids = this._ids(o);
        if (ids.length) this.layer.updateMany(ids, (r: any) => ({...r, presetId: presetID}), {label: "preset"});
    }
    setAnnotationPrivate(o: any, value: boolean) { this.layer.setFlags(this._ids(o), {private: !!value}); }
    setAnnotationReadOnly(o: any, value: boolean) { this.layer.setFlags(this._ids(o), {readOnly: !!value}, {history: false}); }
    setAnnotationLocked(o: any, value: boolean) { this.layer.setFlags(this._ids(o), {locked: !!value}); }
    addComment(o: any, comment: any) {
        const [id] = this._ids(o);
        return id === undefined ? false : !!this.layer.addComment(id, comment);
    }
    deleteComment(o: any, commentId: string) {
        const [id] = this._ids(o);
        return id === undefined ? false : this.layer.removeComment(id, commentId);
    }
    getAnnotationDescription(o: any): string { const [id] = this._ids(o); return id === undefined ? "" : this.layer.describe(id); }
    getDefaultAnnotationName(o: any): string { return this.getAnnotationDescription(o); }
    getAnnotationColor(o: any): string | undefined {
        const [id] = this._ids(o);
        const rec = id === undefined ? null : this.layer.get(id);
        return rec ? this.engine?.presets?.byId?.(rec.presetId)?.color : undefined;
    }

    addHelperAnnotation(o: any) {
        const rec = glStatics().fabric?.decodeNativeItem?.(nativeOf(o));
        if (rec) { this._helpers.push(rec); this.layer.setPreview("annotations-legacy:helper", this._helpers); }
        return o;
    }
    promoteHelperAnnotation(_o?: any) {
        const ids = this.layer.promotePreview("annotations-legacy:helper");
        this._helpers = [];
        return ids.map((id: number) => this.proxyFor(id))[0];
    }
    deleteHelperAnnotation(_o?: any) {
        this._helpers = [];
        this.layer.setPreview("annotations-legacy:helper", null);
    }
    private _helpers: unknown[] = [];

    // ================================================================ selection

    getSelectedAnnotationIds(): number[] { return this.layer.selectedIds(); }
    getSelectedAnnotations(): any { return this._list(() => this.layer.selectedIds(), "getSelectedAnnotations()"); }
    selectAnnotation(o: any, fromCanvas = false) { this.layer.selectIds(this._ids(o), "add"); void fromCanvas; }
    selectAnnotations(list: any, _fromCanvas = false) { this.layer.selectIds(this._ids(list), "replace"); }
    selectAllAnnotations() { this.layer.selectAll(); }
    deselectAnnotation(o: any) { this.layer.selectIds(this._ids(o), "remove"); }
    clearAnnotationSelection() { this.layer.selectIds([], "replace"); }
    clearSelection() { this.clearAnnotationSelection(); }
    isAnnotationSelected(o: any): boolean { const [id] = this._ids(o); return id !== undefined && this.layer.isSelected(id); }
    getSelectionSnapshot(): Uint32Array { return Uint32Array.from(this.layer.selectedIds()); }
    clearSelectionSnapshot() {}

    // ================================================================ editing, focus, highlight

    isEditingObject(): boolean { return !!this.layer.isEditing; }
    isEditing(): boolean { return !!this.layer.isEditing; }
    getEditedObject(): any { const [id] = this.layer.isEditing ? this.layer.selectedIds() : []; return id === undefined ? undefined : this.proxyFor(id); }
    beginSelectionEdit(o?: any) { const [id] = o ? this._ids(o) : this.layer.selectedIds(); if (id !== undefined) this.layer.edit(id); }
    endSelectionEdit() { if (this.layer.isEditing) this.layer.cancelDrawing(); }
    requestEndSelectionEdit() { this.endSelectionEdit(); }
    isOngoingEdit(): boolean { return !!this.layer.isEditing; }
    isOngoingEditOf(o: any): boolean { const [id] = this._ids(o); return !!this.layer.isEditing && id !== undefined && this.layer.isSelected(id); }
    getOngoingEditObject(): any { return this.getEditedObject(); }

    getFocusBBox(o: any): {left: number; top: number; width: number; height: number} | null {
        const [id] = this._ids(o);
        const b = id === undefined ? null : this.layer.bbox(id);
        return b ? {left: b.minX, top: b.minY, width: b.maxX - b.minX, height: b.maxY - b.minY} : null;
    }
    focusArea(bbox: {left: number; top: number; width: number; height: number}, _zoom = true) {
        if (bbox) this.layer.focusBounds({x: bbox.left, y: bbox.top, width: bbox.width, height: bbox.height});
    }
    focusObjectOrArea(o: any, bbox?: any) {
        const [id] = this._ids(o);
        if (id !== undefined) this.layer.focus(id);
        else if (bbox) this.focusArea(bbox);
    }

    highlightAnnotation(o: any) { const [id] = this._ids(o); this.layer.highlight(id ?? null); }
    setHighlight(o: any) { this.highlightAnnotation(o); }
    removeHighlight() { this.layer.highlight(null); }
    reapplyAnnotationFilters() { /* the engine applies filters as data changes */ }
    findSnapTarget(x: number, y: number, radiusPx?: number) { return this.layer.snap(x, y, radiusPx); }
    findIntersectingObjectsByBBox(b: {left: number; top: number; width: number; height: number}): any {
        const ids = this.layer.find({bounds: {minX: b.left, minY: b.top, maxX: b.left + b.width, maxY: b.top + b.height},
            limit: this._owner.materializeCap}).ids;
        return this._list(ids, "findIntersectingObjectsByBBox()");
    }

    // ================================================================ layers

    private _layerView(id: string | undefined): LegacyLayer | undefined {
        if (!id || !this.layer.layers?.byId?.(id)) return undefined;
        let v = this._layerViews.get(id);
        if (!v) this._layerViews.set(id, v = new LegacyLayer(this, id));
        return v;
    }
    getLayer(id?: string): LegacyLayer | undefined { return this._layerView(id ?? this.layer.layers?.activeId); }
    getActiveLayer(): LegacyLayer | undefined { return this._layerView(this.layer.layers?.activeId); }
    getAllLayers(): LegacyLayer[] { return (this.layer.layers?.ordered?.() ?? []).map((l: any) => this._layerView(l.id)!).filter(Boolean); }
    checkLayer(id: string): boolean { return !!this.layer.layers?.byId?.(id); }
    createLayer(id?: string | number): Promise<LegacyLayer | undefined> {
        if (id !== undefined) LOG.once("unsupported", "createLayer(id)", "[annotations-legacy] createLayer(id): the engine assigns layer ids; the id given is not used.");
        const l = this.layer.layers?.create?.(id !== undefined ? String(id) : "");
        if (l) this.layer.layers.setActive(l.id);
        return Promise.resolve(l ? this._layerView(l.id) : undefined);
    }
    deleteLayer(id: string) { return this.layer.removeLayer(id, {withAnnotations: true}); }
    renameLayer(id: string, name: string) { this.layer.layers?.rename?.(id, name); }
    setActiveLayer(id: string) { this.layer.layers?.setActive?.(id); }
    unsetActiveLayer() { this.layer.layers?.unsetActive?.(); }
    selectLayer(id: string) { this.layer.layers?.select?.([id], "add"); }
    deselectLayer(id: string) { this.layer.layers?.select?.([id], "remove"); }
    clearLayerSelection() { this.layer.layers?.select?.([], "replace"); }
    getSelectedLayers(): LegacyLayer[] { return (this.layer.layers?.selected?.() ?? []).map((id: string) => this._layerView(id)!).filter(Boolean); }
    getSelectedLayerIds(): string[] { return this.layer.layers?.selected?.() ?? []; }
    moveLayer(id: string, dir: number) { this.layer.layers?.move?.(id, dir < 0 ? -1 : 1); }
    describeLayer(id: string): string { return this.layer.layers?.byId?.(id)?.name ?? id; }
    setLayerVisibility(id: string, visible: boolean) { this.layer.layers?.setVisible?.(id, !!visible); }
    toggleLayerVisibility(id: string) { const l = this.layer.layers?.byId?.(id); if (l) this.setLayerVisibility(id, l.visible === false); }
    forEachLayerSorted(cb: (l: LegacyLayer) => void) { for (const l of this.getAllLayers()) cb(l); }
    setAnnotationLayer(o: any, layerId: string) { return this.layer.setLayer(this._ids(o), layerId); }
    setAnnotationLayers(list: any, layerId: string) { return this.layer.setLayer(this._ids(list), layerId); }
    removeAnnotationFromLayer(_o: any) {
        LOG.unsupported("removeAnnotationFromLayer", "WebGL annotations always sit in a layer.");
    }
    groupAnnotationsIntoLayer(list: any, name?: string) {
        const l = this.layer.layers?.create?.(name ?? "");
        if (l) this.layer.setLayer(this._ids(list), l.id);
        return l ? this._layerView(l.id) : undefined;
    }
    groupSiblingsByCriterion(o: any, criterion: string, target: any) {
        const [id] = this._ids(o);
        return id === undefined ? null : this.layer.groupByCriterion(id, criterion, target);
    }
    moveAnnotation(o: any, dir: number) { this.layer.moveOrder(this._ids(o), dir < 0 ? "down" : "up"); }
    moveAnnotationBlock(list: any, dir: number) { this.layer.moveOrder(this._ids(list), dir < 0 ? "down" : "up"); }
    sortObjects() {}

    // ================================================================ interaction

    enableAnnotations(on: boolean) { this.engine?.setVisible?.(!!on); }
    setMouseOSDInteractive(on: boolean) { this.module?.setMouseOSDInteractive?.(on); }
    setOSDTracking(on: boolean) { this.module?.setOSDTracking?.(on); }
}

/** The subset of `fabric.Canvas` old code calls. */
export class LegacyCanvas {
    constructor(private readonly _w: LegacyFabricWrapper) {}

    private _all(): any {
        return (this._w as any)._list(() => this._w.layer.listing().ids, "canvas.getObjects()");
    }

    getObjects(_type?: string): any { return this._all(); }
    get _objects(): any {
        LOG.deprecated("canvas._objects", "layer.find / records / idsOf");
        return this._all();
    }
    forEachObject(fn: (o: any, i: number) => void) { this._all().forEach(fn); }
    size(): number { return this._w.layer.count; }
    item(i: number): any { return this._all()[i]; }
    contains(o: any): boolean {
        const l = unwrap(o);
        return !!l && l.boundHost === this._w && !l.tombstone && !!this._w.layer.get(l.boundId);
    }
    findTarget(e: any): any {
        const [id] = this._w.layer.hitTestAt(e?.e ?? e) || [];
        return id === undefined ? undefined : this._w.proxyFor(id);
    }
    getActiveObject(): any { const [id] = this._w.layer.selectedIds(); return id === undefined ? undefined : this._w.proxyFor(id); }
    getActiveObjects(): any { return this._w.getSelectedAnnotations(); }
    setActiveObject(o: any) { this._w.selectAnnotations(o); return this; }
    discardActiveObject() { this._w.clearAnnotationSelection(); return this; }
    sendToBack(o: any) { this._w.layer.moveOrder((this._w as any)._ids(o), "back"); return this; }
    bringToFront(o: any) { this._w.layer.moveOrder((this._w as any)._ids(o), "front"); return this; }
    sendBackwards(o: any) { this._w.layer.moveOrder((this._w as any)._ids(o), "down"); return this; }
    bringForward(o: any) { this._w.layer.moveOrder((this._w as any)._ids(o), "up"); return this; }
    requestRenderAll() { this._flush(); this._w.layer.requestRender(); return this; }
    renderAll() { return this.requestRenderAll(); }
    calcOffset() { return this; }
    add(...objects: any[]) {
        for (const o of objects) {
            const n = nativeOf(o);
            if (n.factoryID || unwrap(o)) this._w.addAnnotation(o);
            else { LOG.unsupported("canvas.add(non-annotation)", "drawn as a temporary preview."); this._w.addHelperAnnotation(o); }
        }
        return this;
    }
    remove(...objects: any[]) { for (const o of objects) this._w.deleteAnnotation(o); return this; }
    on(name: string, fn: (e: any) => void) {
        const map: Record<string, string> = {
            "selection:created": "annotation-selection-changed", "selection:updated": "annotation-selection-changed",
            "selection:cleared": "annotation-selection-changed", "object:added": "annotation-create",
            "object:removed": "annotation-delete", "object:modified": "annotation-replace",
        };
        const legacy = map[name];
        if (legacy) this._w.addHandler(legacy, e => fn({...e, target: e.object ?? e.next}));
        else LOG.unsupported(`canvas.on('${name}')`, "listen to the wrapper's annotation-* events or the viewer's canvas-* events.");
        return this;
    }
    off(_name: string, _fn?: any) { return this; }
    getZoom(): number { return this._w.layer.view?.()?.scale ?? 1; }
    get viewportTransform(): number[] { return this._w.layer.view?.()?.m ?? [1, 0, 0, 1, 0, 0]; }
    get width(): number { return this._w.layer.view?.()?.cssW ?? 0; }
    get height(): number { return this._w.layer.view?.()?.cssH ?? 0; }
    setViewportTransform() { LOG.unsupported("canvas.setViewportTransform()", "the viewport is OpenSeadragon's."); return this; }
    getContext(): null { LOG.unsupported("canvas.getContext()", "there is no fabric canvas."); return null; }
    getElement(): null { LOG.unsupported("canvas.getElement()", "there is no fabric canvas."); return null; }
    clear() { LOG.unsupported("canvas.clear()", "use deleteAllAnnotations() for annotations."); return this; }
    private _flush() {
        // geometry writes on proxies are flushed by microtask already; nothing pending here.
    }
}
