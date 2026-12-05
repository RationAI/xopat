/**
 * Scripting namespaces `annotationsRead` / `annotationsWrite`.
 *
 * The same names as the fabric `annotations` module, so scripts and assistant
 * hints that say "annotations" reach whichever annotation backend the deployment
 * runs. When the fabric module is loaded it owns the names and this module
 * stays out: it does not ingest, and a later fabric ingest replaces it.
 *
 * Every method acts on the viewer bound to the script context
 * (`this.activeViewer`), never on a global viewer.
 */
import type {AnnotationFilter, GLAnnotationLayer} from "../layer";
import type {AnnotationRecord} from "../types";
import {KINDS, kindTitle} from "../kinds";
import {geometryOf, normalizeRecord, zRangeOf} from "../records";
import type {Preset} from "../presets";
import {
    BULK_CONSENT_ABOVE, MAX_PAGE, boxFromWire, geometryFromWire, layerToWire, mergeMeta, metricsToWire, pageOf,
    recordToWire, typeOfKind,
} from "./shared";
import type {WireAnnotation} from "./shared";

/** What the namespaces need from the module (structural: no import of the class). */
interface ScriptingHost {
    presets: any;
    settings: any;
    editingEnabled: boolean;
    layerFor(viewer: any): GLAnnotationLayer | undefined;
    activePresetId(): string;
    presetInUse(id: string): boolean;
    updateSettings(patch: Record<string, unknown>): void;
    t(key: string, opts?: any): string;
}

type Ref = number | string;

const STATE_KEY = "__annotationsGlScriptState";
const VISUAL_PROPERTIES: Record<string, (v: unknown) => unknown> = {
    fillOpacity: v => Math.max(0, Math.min(1, Number(v))),
    strokeOpacity: v => Math.max(0, Math.min(1, Number(v))),
    strokePx: v => Math.max(0.5, Math.min(8, Number(v))),
    showLabels: v => !!v,
    commentsEnabled: v => !!v,
};

export function registerScripting(module: ScriptingHost, moduleId: string) {
    const g = globalThis as any;
    const SM = g.ScriptingManager;
    if (!SM?.registerExternalApi || !SM.XOpatScriptingApi) return;

    // The fabric engine registers the same namespaces. Its marker, not the global:
    // the legacy-API layer over this module defines `OSDAnnotations` too.
    const yields = () => g.OSDAnnotations?.engine === "fabric";
    const dtypesSource = {
        kind: "url",
        value: `${g.APPLICATION_CONTEXT?.url ?? ""}modules/${moduleId}/scripting/annotations-gl.d.ts`,
    };

    const Base = SM.XOpatScriptingApi as new (...args: any[]) => any;

    class Common extends Base {
        isAvailable(): boolean {
            return !yields();
        }

        _layer(): GLAnnotationLayer {
            const layer = module.layerFor((this as any).activeViewer);
            if (!layer) throw new Error("Annotations are not available for the bound viewer.");
            return layer;
        }

        _state(): {presetId?: string} {
            const meta = (this as any).scriptingContext?.metadata;
            if (!meta) return {};
            return meta[STATE_KEY] || (meta[STATE_KEY] = {});
        }

        _activePresetId(): string {
            const own = this._state().presetId;
            return own && module.presets.byId(own) ? own : module.activePresetId();
        }

        /** Runtime id for a reference: a number is the id, a string the persisted uid (or a numeric id). */
        _id(layer: GLAnnotationLayer, ref: Ref): number | undefined {
            if (typeof ref === "number") return layer.store.slotOf(ref) >= 0 ? ref : layer.idOfUid(ref);
            if (typeof ref !== "string" || !ref) return undefined;
            const byUid = layer.idOfUid(ref);
            if (byUid !== undefined) return byUid;
            const n = Number(ref);
            return Number.isInteger(n) && layer.store.slotOf(n) >= 0 ? n : undefined;
        }

        _require(layer: GLAnnotationLayer, ref: Ref): number {
            const id = this._id(layer, ref);
            if (id === undefined) throw new Error(`Annotation '${String(ref)}' was not found.`);
            return id;
        }

        _wire(layer: GLAnnotationLayer, id: number, geometry = true): WireAnnotation | null {
            const rec = layer.get(id);
            return rec ? recordToWire(rec, {bbox: layer.bbox(id), value: layer.labelOf(id), roi: layer.isRoi(id)}, geometry) : null;
        }

        _filter(layer: GLAnnotationLayer, input: any): AnnotationFilter {
            const f: AnnotationFilter = {};
            if (!input || typeof input !== "object") return f;
            const bounds = boxFromWire(input.bounds);
            if (bounds) f.bounds = bounds;
            if (typeof input.presetId === "string") f.presetId = input.presetId;
            if (typeof input.layerId === "string") f.layerId = input.layerId;
            if (input.kind !== undefined) {
                const type = typeOfKind(input.kind);
                if (!type) throw new Error(`Unknown annotation kind '${String(input.kind)}'.`);
                f.type = type;
            }
            if (Array.isArray(input.ids)) {
                f.ids = input.ids.slice(0, MAX_PAGE * 50).map((r: Ref) => this._id(layer, r)).filter((x: any) => x !== undefined);
            }
            return f;
        }

        _presetWire(p: Preset | undefined) {
            if (!p) return null;
            return {
                presetId: p.presetID, name: module.presets.nameOf(p), color: p.color, kind: p.factoryID,
                meta: {...p.meta}, active: p.presetID === this._activePresetId(),
                // Fabric-era names (deprecated), read by scripts stored before the engine switch.
                presetID: p.presetID, factoryID: p.factoryID,
            };
        }

        _requireLayers(layer: GLAnnotationLayer) {
            if (!layer.layers.enabled) throw new Error("Layers are switched off in this deployment.");
        }

        _assertWritable() {
            if (!module.editingEnabled) throw new Error("Editing annotations is switched off.");
        }
    }

    class XOpatAnnotationsReadScriptApi extends Common {
        static ScriptApiMetadata = {
            dtypesSource,
            assistant: {
                intentPatterns: [/annotat|measure|outlin|marking|comment|\broi\b|region of interest/i],
                examples: [
                    "To report annotations: `const page = await annotationsRead.list({ limit: 50, geometry: false }); return page.items.map(a => ({ id: a.id, kind: a.kind, presetId: a.presetId, value: a.value?.text }));` — a slide can hold millions, so `list` is paged (`total`, `truncated`); narrow it with `bounds`, `presetId`, `kind`. The class of an annotation is its preset (`getPresets()` → `name`).",
                    "To count objects per class inside regions of interest: `return annotationsRead.roiStats().map(r => ({ roi: r.roiId, total: r.total, perMm2: r.densityPerMm2, classes: r.byPreset.map(c => c.name + ': ' + c.count) }));` — an object counts when its centroid is inside; `listInRoi(roiId)` pages the members.",
                ],
            },
        };

        constructor(namespace: string) {
            super(
                namespace,
                "Read Annotations",
                "Read annotations, their measured values, comments, classes (presets) and layers for the viewer bound to the current script context. Usually the viewer should first be selected for this script context by application.setActiveViewer(contextId). A slide can hold millions of annotations: list() is paged and filterable."
            );
        }

        count(filter?: any): number {
            const layer = this._layer();
            return layer.find({...this._filter(layer, filter), limit: 0}).total;
        }

        list(options?: any) {
            const layer = this._layer();
            const {limit, offset} = pageOf(options);
            const found = layer.find({...this._filter(layer, options), limit, offset});
            const geometry = options?.geometry !== false;
            const items = found.ids.map(id => this._wire(layer, id, geometry)).filter(Boolean);
            return {items, total: found.total, offset, truncated: offset + items.length < found.total};
        }

        get(ref: Ref) {
            const layer = this._layer();
            const id = this._id(layer, ref);
            return id === undefined ? null : this._wire(layer, id);
        }

        getSelected(options?: any) {
            const layer = this._layer();
            const {limit, offset} = pageOf(options);
            const all = layer.selectedIds();
            const geometry = options?.geometry !== false;
            const items = all.slice(offset, offset + limit).map(id => this._wire(layer, id, geometry)).filter(Boolean);
            return {items, total: all.length, offset, truncated: offset + items.length < all.length};
        }

        hitTest(x: number, y: number) {
            const layer = this._layer();
            if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("hitTest(x, y) needs image pixel coordinates.");
            return layer.hitTest(x, y).slice(0, 50).map(id => this._wire(layer, id, false)).filter(Boolean);
        }

        measure(ref: Ref) {
            const layer = this._layer();
            const id = this._require(layer, ref);
            const rec = layer.get(id);
            return metricsToWire(layer.metrics(id), rec ? layer.measure(rec) : "");
        }

        listComments(options?: any) {
            const layer = this._layer();
            const {limit} = pageOf(options);
            const includeRemoved = options?.includeRemoved === true;
            const out: any[] = [];
            // Comments are rare data: only annotations that carry any are visited.
            for (const [slot, ex] of layer.store.extras) {
                if (!ex.comments || !layer.store.isLive(slot)) continue;
                for (const c of ex.comments) {
                    if (c.removed && !includeRemoved) continue;
                    out.push({...c, author: c.author ? {...c.author} : undefined, annotationId: layer.store.idOf(slot)});
                    if (out.length >= limit) return out;
                }
            }
            return out;
        }

        getComments(ref: Ref, includeRemoved?: boolean) {
            const layer = this._layer();
            const id = this._id(layer, ref);
            const rec = id === undefined ? null : layer.get(id);
            return (rec?.comments || []).filter(c => includeRemoved === true || !c.removed).map(c => ({...c, annotationId: id}));
        }

        getCommentsEnabled(): boolean {
            return !!module.settings.commentsEnabled;
        }

        getPresets(options?: any) {
            const all: Preset[] = module.presets.all();
            const list = options?.usedOnly === true ? all.filter(p => module.presetInUse(p.presetID)) : all;
            return list.map(p => this._presetWire(p));
        }

        getPreset(id: string) {
            return this._presetWire(module.presets.byId(String(id)));
        }

        getActivePreset() {
            return this._presetWire(module.presets.byId(this._activePresetId()));
        }

        getLayers() {
            const layer = this._layer();
            return layer.layers.ordered().map(l => layerToWire(l, layer.layers.activeId));
        }

        // ---- names of the fabric `annotations` namespaces, so stored scripts keep running

        getAnnotationCount(): number {
            return this.count();
        }

        /** Bounded: the first page only (see `list` for paging). */
        getAnnotations() {
            return this.list({limit: MAX_PAGE}).items;
        }

        getSelectedAnnotations() {
            return this.getSelected({limit: MAX_PAGE}).items;
        }

        getAnnotation(ref: Ref) {
            return this.get(ref);
        }

        getAvailableFactories() {
            return this.getShapeKinds().map((k: {kind: string; title: string}) => ({factoryID: k.kind, title: k.title}));
        }

        getShapeKinds() {
            return KINDS.list().map(k => ({kind: k.id, title: kindTitle(k, key => module.t(key))}));
        }

        listRois() {
            const layer = this._layer();
            return layer.rois().slice(0, MAX_PAGE).map(id => this._wire(layer, id, false)).filter(Boolean);
        }

        roiStats(ref?: Ref) {
            const layer = this._layer();
            const ids = ref === undefined || ref === null ? layer.rois().slice(0, MAX_PAGE) : [this._require(layer, ref)];
            if (ids.length === 1 && !layer.isRoi(ids[0])) throw new Error(`Annotation '${String(ref)}' is not a region of interest.`);
            return layer.roiStats(ids).map(s => ({
                roiId: s.roiId, areaPx: s.areaPx, areaUm2: s.areaUm2, total: s.total, densityPerMm2: s.densityPerMm2,
                byPreset: s.byPreset.map(l => ({presetId: l.presetId, name: module.presets.nameOf(module.presets.byId(l.presetId)),
                    count: l.count, areaPx: l.areaPx, areaUm2: l.areaUm2, fraction: l.fraction})),
            }));
        }

        listInRoi(ref: Ref, options?: any) {
            const layer = this._layer();
            const roi = this._require(layer, ref);
            if (!layer.isRoi(roi)) throw new Error(`Annotation '${String(ref)}' is not a region of interest.`);
            const {limit, offset} = pageOf(options);
            const all = layer.inRoi(roi);
            const geometry = options?.geometry !== false;
            const items = Array.from(all.subarray(offset, offset + limit)).map(id => this._wire(layer, id, geometry)).filter(Boolean);
            return {items, total: all.length, offset, truncated: offset + items.length < all.length};
        }
    }

    class XOpatAnnotationsWriteScriptApi extends Common {
        static ScriptApiMetadata = {
            dtypesSource,
            assistant: {
                intentPatterns: [/annotat|draw|outlin|\bmark\b|label/i],
            },
        };

        constructor(namespace: string) {
            super(
                namespace,
                "Write Annotations",
                "Create, modify and remove annotations, comments, classes (presets) and layers for the viewer bound to the current script context. Coordinates are image pixels. New annotations take the class given as `presetId`, else the one chosen with selectPreset(), else the class active in the UI. Changes are undoable by the user."
            );
        }

        _build(layer: GLAnnotationLayer, input: any): Record<string, unknown> | null {
            if (!input || typeof input !== "object") return null;
            const presetId = typeof input.presetId === "string" && input.presetId ? input.presetId : this._activePresetId();
            const preset = module.presets.byId(presetId);
            if (!preset) throw new Error(`Preset '${presetId}' does not exist. See annotationsRead.getPresets().`);
            const type = typeOfKind(input.kind ?? preset.factoryID);
            if (!type) throw new Error(`Unknown annotation kind '${String(input.kind)}'. See annotationsRead.getShapeKinds().`);
            const geometry = geometryFromWire(type, input.geometry);
            if (!geometry) return null;
            if (input.layerId !== undefined) this._requireLayers(layer);
            if (input.layerId !== undefined && !layer.layers.byId(String(input.layerId))) {
                throw new Error(`Layer '${String(input.layerId)}' does not exist. See annotationsRead.getLayers().`);
            }
            const user = g.XOpatUser?.instance?.();
            // Like a drawn one, a new annotation sits on the current focal plane unless told otherwise.
            const plane = layer.currentPlane();
            const zRange = input.zRange === null ? undefined
                : input.zRange !== undefined ? zRangeOf(input.zRange) : plane >= 0 ? [plane, plane] : undefined;
            if (input.zRange && !zRange) throw new Error("`zRange` must be [first, last] plane indices, first <= last.");
            const rec = {
                ...geometry, presetId, layerId: input.layerId, zRange,
                label: input.label, meta: input.meta, private: input.private === true, locked: input.locked === true,
                created: Date.now(), author: user?.id ? {id: user.id, name: user.name} : undefined,
            };
            // Same gate the layer applies, run here so a call can say which input it refused.
            const normal = normalizeRecord(rec);
            return normal && geometryOf(normal) ? rec : null;
        }

        async _consentBulk(count: number) {
            if (count <= BULK_CONSENT_ABOVE) return;
            await (this as any).requireActionConsent({
                title: module.t("scripting.bulk.title"),
                description: module.t("scripting.bulk.description", {count}),
                details: [module.t("scripting.bulk.detail")],
                mode: "warning",
                confirmLabel: module.t("scripting.bulk.confirm"),
                cancelLabel: module.t("scripting.bulk.cancel"),
                rejectedMessage: `Adding ${count} annotations was blocked by the user.`,
                cacheKey: "annotations:bulk-write",
            });
        }

        async create(input: any) {
            this._assertWritable();
            const layer = this._layer();
            const rec = this._build(layer, input);
            const ids = rec ? layer.add([rec]) : [];
            if (!ids.length) {
                throw new Error("The annotation was not created: its geometry is missing, malformed or has zero size.");
            }
            await layer.whenSettled();
            return this._wire(layer, ids[0]);
        }

        async createMany(inputs: any[]) {
            this._assertWritable();
            if (!Array.isArray(inputs)) throw new Error("createMany(inputs) needs an array.");
            await this._consentBulk(inputs.length);
            const layer = this._layer();
            const skipped: number[] = [];
            const recs: Record<string, unknown>[] = [];
            inputs.forEach((input, i) => {
                const rec = this._build(layer, input);
                if (rec) recs.push(rec); else skipped.push(i);
            });
            // One undo step for the whole call; an invalid input is reported, not fatal.
            const ids = layer.add(recs);
            await layer.whenSettled();
            return {requested: inputs.length, created: ids.length, skipped, ids};
        }

        async update(ref: Ref, patch: any) {
            this._assertWritable();
            const layer = this._layer();
            const id = this._require(layer, ref);
            const rec = layer.get(id)!;
            if (!patch || typeof patch !== "object") throw new Error("update(ref, patch) needs a patch object.");
            if (rec.readOnly) throw new Error("This annotation is read-only.");
            const next: Partial<AnnotationRecord> & Record<string, unknown> = {};
            if (patch.geometry !== undefined) {
                const type = typeOfKind(patch.kind) ?? rec.type;
                const geometry = geometryFromWire(type, patch.geometry);
                if (!geometry) throw new Error("The geometry does not describe this annotation kind.");
                Object.assign(next, geometry);
            } else if (patch.kind !== undefined && typeOfKind(patch.kind) !== rec.type) {
                throw new Error("Changing the kind needs a geometry for the new kind.");
            }
            if (patch.presetId !== undefined) {
                if (!module.presets.byId(String(patch.presetId))) throw new Error(`Preset '${String(patch.presetId)}' does not exist.`);
                next.presetId = String(patch.presetId);
            }
            if (patch.layerId !== undefined) {
                this._requireLayers(layer);
                if (!layer.layers.byId(String(patch.layerId))) throw new Error(`Layer '${String(patch.layerId)}' does not exist.`);
                next.layerId = String(patch.layerId);
            }
            if (patch.label !== undefined) next.label = patch.label === null ? undefined : patch.label;
            if (patch.meta !== undefined) next.meta = mergeMeta(rec.meta, patch.meta) as any;
            if (patch.private !== undefined) next.private = patch.private === true;
            if (patch.zRange !== undefined) {
                const z = patch.zRange === null ? undefined : zRangeOf(patch.zRange);
                if (patch.zRange !== null && !z) throw new Error("`zRange` must be [first, last] plane indices, first <= last.");
                next.zRange = z;
            }
            // A locked annotation takes no change except being unlocked first.
            const lockedAfterUnlock = patch.locked === false ? false : !!rec.locked;
            if (lockedAfterUnlock && Object.keys(next).length) {
                throw new Error("This annotation is locked. Pass `locked: false` in the same patch to change it.");
            }
            if (patch.locked !== undefined) next.locked = patch.locked === true;
            if (!Object.keys(next).length) return this._wire(layer, id);
            if (!layer.update(id, next)) throw new Error("The change was rejected: the resulting annotation is not valid.");
            await layer.whenSettled();
            return this._wire(layer, id);
        }

        async remove(refs: Ref | Ref[]) {
            this._assertWritable();
            const layer = this._layer();
            const ids = (Array.isArray(refs) ? refs : [refs]).map(r => this._id(layer, r))
                .filter((id): id is number => id !== undefined)
                // Locked and read-only annotations are not the script's to delete.
                .filter(id => { const r = layer.get(id); return !!r && !r.locked && !r.readOnly; });
            if (ids.length) {
                layer.remove(ids);
                await layer.whenSettled();
            }
            return ids.length;
        }

        setDisplayValue(ref: Ref, value: string | number | boolean | null) {
            const layer = this._layer();
            layer.setDisplayValue(this._require(layer, ref), value);
            return true;
        }

        select(refs: Ref | Ref[]) {
            const layer = this._layer();
            const ids = (Array.isArray(refs) ? refs : [refs]).map(r => this._id(layer, r)).filter((id): id is number => id !== undefined);
            layer.selectIds(ids);
            return ids.length;
        }

        focus(ref: Ref) {
            const layer = this._layer();
            layer.focus(this._require(layer, ref));
            return true;
        }

        async addComment(ref: Ref, comment: any) {
            this._assertWritable();
            if (!module.settings.commentsEnabled) throw new Error("Comments are switched off.");
            const layer = this._layer();
            const id = this._require(layer, ref);
            const input = typeof comment === "string" ? {content: comment} : comment;
            const added = layer.addComment(id, {content: String(input?.content ?? ""), replyTo: input?.replyTo});
            if (!added) throw new Error("A comment needs non-empty content.");
            await layer.whenSettled();
            return {...added, annotationId: id};
        }

        async deleteComment(ref: Ref, commentId: string) {
            this._assertWritable();
            const layer = this._layer();
            const ok = layer.removeComment(this._require(layer, ref), String(commentId));
            await layer.whenSettled();
            return ok;
        }

        createPreset(input?: any) {
            this._assertWritable();
            const kind = input?.kind ?? "polygon";
            if (!typeOfKind(kind)) throw new Error(`Unknown annotation kind '${String(kind)}'.`);
            const p: Preset = module.presets.create(String(input?.color ?? "#e53935"),
                String(input?.name ?? module.t("ui.classes.defaultName", {n: module.presets.all().length + 1})), String(kind).toLowerCase());
            if (input?.meta) module.presets.update(p.presetID, {meta: mergeMeta(p.meta, input.meta) as any});
            if (input?.activate === true) this._state().presetId = p.presetID;
            return this._presetWire(p);
        }

        updatePreset(id: string, patch: any) {
            this._assertWritable();
            const p: Preset | undefined = module.presets.byId(String(id));
            if (!p) throw new Error(`Preset '${String(id)}' does not exist.`);
            if (!patch || typeof patch !== "object") throw new Error("updatePreset(id, patch) needs a patch object.");
            const change: Record<string, unknown> = {};
            if (patch.color !== undefined) change.color = String(patch.color);
            if (patch.kind !== undefined) {
                if (!typeOfKind(patch.kind)) throw new Error(`Unknown annotation kind '${String(patch.kind)}'.`);
                change.factoryID = String(patch.kind).toLowerCase();
            }
            if (patch.meta !== undefined) change.meta = mergeMeta(p.meta, patch.meta);
            if (patch.name !== undefined) change.name = String(patch.name);
            module.presets.update(p.presetID, change);
            return this._presetWire(module.presets.byId(p.presetID));
        }

        deletePreset(id: string) {
            this._assertWritable();
            const key = String(id);
            if (!module.presets.byId(key)) throw new Error(`Preset '${key}' does not exist.`);
            if (module.presetInUse(key)) throw new Error(`Preset '${key}' is used by annotations and cannot be deleted.`);
            module.presets.remove(key);
            if (this._state().presetId === key) delete this._state().presetId;
            return true;
        }

        selectPreset(id: string) {
            const p = module.presets.byId(String(id));
            if (!p) throw new Error(`Preset '${String(id)}' does not exist.`);
            this._state().presetId = p.presetID;
            return this._presetWire(p);
        }

        clearSelectedPreset() {
            delete this._state().presetId;
            return null;
        }

        createLayer(input?: any) {
            this._assertWritable();
            const layer = this._layer();
            this._requireLayers(layer);
            const l = layer.layers.create(String(input?.name ?? module.t("ui.layers.defaultName", {n: layer.layers.ordered().length + 1})));
            if (input?.activate === true) layer.layers.setActive(l.id);
            return layerToWire(l, layer.layers.activeId);
        }

        updateLayer(id: string, patch: any) {
            this._assertWritable();
            const layer = this._layer();
            const key = String(id);
            this._requireLayers(layer);
            if (!layer.layers.byId(key)) throw new Error(`Layer '${key}' does not exist.`);
            if (patch?.name !== undefined) layer.layers.rename(key, String(patch.name));
            if (patch?.visible !== undefined) layer.layers.setVisible(key, patch.visible === true);
            if (Number.isFinite(patch?.opacity)) layer.layers.setOpacity(key, patch.opacity);
            if (patch?.active === true) layer.layers.setActive(key);
            return layerToWire(layer.layers.byId(key)!, layer.layers.activeId);
        }

        async moveToLayer(refs: Ref | Ref[], layerId: string) {
            this._assertWritable();
            const layer = this._layer();
            const key = String(layerId);
            this._requireLayers(layer);
            if (!layer.layers.byId(key)) throw new Error(`Layer '${key}' does not exist.`);
            const ids = (Array.isArray(refs) ? refs : [refs]).map(r => this._id(layer, r)).filter((id): id is number => id !== undefined);
            layer.updateMany(ids, r => ({...r, layerId: key}), {label: "layer"});
            await layer.whenSettled();
            return ids.length;
        }

        async setRoi(refs: Ref | Ref[], value: boolean) {
            this._assertWritable();
            const layer = this._layer();
            const ids = (Array.isArray(refs) ? refs : [refs]).map(r => this._id(layer, r)).filter((id): id is number => id !== undefined);
            const changed = layer.setRoi(ids, value !== false);
            await layer.whenSettled();
            return changed.length;
        }

        setRoiConstraint(mode: "off" | "clip") {
            if (mode !== "off" && mode !== "clip") throw new Error("setRoiConstraint takes \"off\" or \"clip\".");
            module.updateSettings({roiConstraint: mode});
            return mode;
        }

        // ---- names of the fabric `annotations` namespaces, so stored scripts keep running

        /** Fabric-style input (`factoryID`, `parameters`) is read as `kind` / `geometry`. */
        _legacyInput(input: any): any {
            if (!input || typeof input !== "object") return input;
            const out = {...input};
            if (out.kind === undefined && typeof out.factoryID === "string") out.kind = out.factoryID;
            if (out.geometry === undefined && out.parameters !== undefined) out.geometry = out.parameters;
            if (out.presetId === undefined && typeof out.presetID === "string") out.presetId = out.presetID;
            return out;
        }

        createAnnotation(input: any) {
            return this.create(this._legacyInput(input));
        }

        createAnnotations(inputs: any[]) {
            return this.createMany(Array.isArray(inputs) ? inputs.map(i => this._legacyInput(i)) : inputs);
        }

        updateAnnotation(ref: Ref, patch: any) {
            return this.update(ref, this._legacyInput(patch));
        }

        async deleteAnnotation(ref: Ref) {
            return (await this.remove(ref)) > 0;
        }

        deleteAnnotations(refs: Ref[]) {
            return this.remove(refs);
        }

        setAnnotationPreset(ref: Ref, presetId: string) {
            return this.update(ref, {presetId});
        }

        setAnnotationPrivate(ref: Ref, value: boolean) {
            return this.update(ref, {private: value === true});
        }

        setCommonVisualProperty(name: string, value: unknown) {
            const mapped = ({opacity: "fillOpacity", originalStrokeWidth: "strokePx"} as Record<string, string>)[name] ?? name;
            return this.setVisualProperty(mapped, value);
        }

        setVisualProperty(name: string, value: unknown) {
            const coerce = VISUAL_PROPERTIES[name];
            if (!coerce || !Object.prototype.hasOwnProperty.call(VISUAL_PROPERTIES, name)) {
                throw new Error(`Unknown visual property '${String(name)}'. Known: ${Object.keys(VISUAL_PROPERTIES).join(", ")}.`);
            }
            const v = coerce(value);
            if (typeof v === "number" && !Number.isFinite(v)) throw new Error(`'${name}' needs a number.`);
            module.updateSettings({[name]: v});
            return module.settings[name];
        }
    }

    for (const [namespace, Api] of [["annotationsRead", XOpatAnnotationsReadScriptApi], ["annotationsWrite", XOpatAnnotationsWriteScriptApi]] as const) {
        SM.registerExternalApi(async (manager: any) => {
            if (yields()) return;
            await manager.ingestApi(new (Api as any)(namespace));
        }, {label: namespace});
    }
}
