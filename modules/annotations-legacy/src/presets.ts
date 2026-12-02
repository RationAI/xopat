/**
 * `module.presets` (fabric `PresetManager`), `OSDAnnotations.Preset` and
 * `OSDAnnotations.Layer`, over the WebGL engine's class and layer registries.
 * Classes are few, so these are plain live views: every read goes to the engine.
 */
import {gl} from "./env";
import {LOG} from "./log";

const button = (isLeft: unknown) => (isLeft === false ? "secondary" : "primary");

export class LegacyPreset {
    /** Temporary meta (never persisted) — kept here, as fabric kept it on the preset object. */
    private static readonly _temp = new Map<string, Record<string, unknown>>();

    constructor(private readonly _id: string, private readonly _manager: LegacyPresetManager) {}

    private _p(): any { return gl()?.presets?.byId?.(this._id); }

    get presetID(): string { return this._id; }
    get color(): string { return this._p()?.color ?? "#808080"; }
    set color(c: string) { gl()?.presets?.update?.(this._id, {color: c}); }
    get meta(): Record<string, any> { return this._p()?.meta ?? {}; }
    set meta(m: Record<string, any>) { gl()?.presets?.update?.(this._id, {meta: m}); }
    get factoryID(): string { return this._p()?.factoryID ?? "polygon"; }
    get objectFactory(): any { return this._manager.context?.getAnnotationObjectFactory?.(this.factoryID); }
    set objectFactory(f: any) { if (f?.factoryID) gl()?.presets?.update?.(this._id, {factoryID: f.factoryID}); }
    get category(): string { return gl()?.presets?.nameOf?.(this._p()) ?? this._id; }

    getMetaName(key = "category"): string | undefined { return this.meta?.[key]?.name; }
    getMetaValue(key = "category"): unknown { return this.meta?.[key]?.value; }
    setTemporaryMeta(key: string, value: unknown) {
        const m = LegacyPreset._temp.get(this._id) ?? {};
        m[key] = value;
        LegacyPreset._temp.set(this._id, m);
    }
    getTemporaryMeta(key: string): unknown { return LegacyPreset._temp.get(this._id)?.[key]; }

    toJSONFriendlyObject(): Record<string, unknown> {
        return {presetID: this._id, color: this.color, factoryID: this.factoryID, meta: JSON.parse(JSON.stringify(this.meta))};
    }

    static fromJSONFriendlyObject(obj: any, _factoryGetter?: unknown): Record<string, unknown> {
        return obj && typeof obj === "object" ? {...obj} : {};
    }
}

export class LegacyPresetManager {
    private readonly _views = new Map<string, LegacyPreset>();

    constructor(readonly context: any) {}

    private _reg(): any { return gl()?.presets; }

    /** The object view of a class (stable identity per id). */
    view(id: string | undefined | null): LegacyPreset | undefined {
        if (!id || !this._reg()?.byId?.(id)) return undefined;
        let v = this._views.get(id);
        if (!v) this._views.set(id, v = new LegacyPreset(id, this));
        return v;
    }

    get left(): LegacyPreset | undefined { return this.view(gl()?.boundPresetId?.("primary") ?? gl()?.activePresetId?.("primary")); }
    set left(p: any) { this.selectPreset(p?.presetID ?? p, true); }
    get right(): LegacyPreset | undefined { return this.view(gl()?.boundPresetId?.("secondary")); }
    set right(p: any) { this.selectPreset(p?.presetID ?? p, false); }
    get length(): number { return this._reg()?.all?.().length ?? 0; }

    get(id?: string): LegacyPreset | undefined { return id === undefined ? this.left : this.view(id); }
    exists(id: string): boolean { return !!this._reg()?.byId?.(id); }
    getExistingIds(): string[] { return (this._reg()?.all?.() ?? []).map((p: any) => p.presetID); }
    getActivePreset(isLeft: unknown = true): LegacyPreset | undefined { return isLeft === false ? this.right : this.left; }
    ensureActivePreset(isLeft: unknown = true): LegacyPreset | undefined {
        return this.getActivePreset(isLeft) ?? this.view(gl()?.activePresetId?.(button(isLeft)));
    }
    getPreset(isLeft: unknown = true) { return this.getActivePreset(isLeft); }

    addPreset(id?: string, categoryName = "", color?: string, factory?: any): LegacyPreset | undefined {
        const reg = this._reg();
        if (!reg) return undefined;
        const factoryID = (typeof factory === "string" ? factory : factory?.factoryID) || "polygon";
        const c = color || this.randomColorHexString();
        if (id !== undefined && id !== null && String(id)) {
            if (!reg.byId(String(id))) {
                reg.upsert({presetID: String(id), color: c, factoryID, meta: {category: {name: "Category", value: categoryName}}});
            }
            return this.view(String(id));
        }
        return this.view(reg.create(c, categoryName, factoryID)?.presetID);
    }

    getOrCreate(id: string, categoryName = ""): LegacyPreset | undefined {
        return this.view(id) ?? this.addPreset(id, categoryName);
    }

    updatePreset(id: string, properties: Record<string, any> = {}): LegacyPreset | undefined {
        const reg = this._reg();
        if (!reg?.byId?.(id)) return undefined;
        const patch: Record<string, unknown> = {};
        if (typeof properties.color === "string") patch.color = properties.color;
        if (typeof properties.category === "string") patch.name = properties.category;
        if (properties.meta && typeof properties.meta === "object") patch.meta = properties.meta;
        const factoryID = properties.factoryID ?? properties.objectFactory?.factoryID;
        if (typeof factoryID === "string") patch.factoryID = factoryID;
        reg.update(id, patch);
        return this.view(id);
    }

    removePreset(id: string): boolean {
        const ok = !!this._reg()?.remove?.(id);
        if (ok) this._views.delete(id);
        return ok;
    }

    selectPreset(id: string | null | undefined, isLeft: unknown = true) {
        gl()?.setActivePreset?.(id ?? null, button(isLeft));
    }

    addCustomMeta(id: string, name: string, value: unknown, key?: string): string | null {
        const reg = this._reg();
        if (!reg?.byId?.(id)) return null;
        if (key) {
            const meta = {...reg.byId(id).meta, [key]: {name, value}};
            reg.update(id, {meta});
            return key;
        }
        return reg.addMeta(id, name, value as any);
    }

    deleteCustomMeta(id: string, key: string): boolean { return !!this._reg()?.removeMeta?.(id, key); }

    getAnnotationOptions(isLeft: unknown = true): Record<string, unknown> {
        const p = this.ensureActivePreset(isLeft);
        return this.getAnnotationOptionsFromInstance(p, isLeft);
    }

    getAnnotationOptionsFromInstance(preset: any, isLeft: unknown = true): Record<string, unknown> {
        const id = preset?.presetID ?? gl()?.activePresetId?.(button(isLeft)) ?? "";
        const color = this._reg()?.byId?.(id)?.color ?? "#808080";
        return {...this.getCommonProperties(preset), presetID: id, color, stroke: color, fill: color, isLeftClick: isLeft !== false};
    }

    getCommonProperties(preset?: any): Record<string, unknown> {
        const s = gl()?.settings ?? {};
        return {presetID: preset?.presetID, opacity: s.fillOpacity, strokeWidth: s.strokePx, originalStrokeWidth: s.strokePx};
    }

    get commonAnnotationVisuals(): Record<string, unknown> { return this.getCommonProperties(); }
    setCommonVisualProp(name: string, value: unknown) { this.context?.setAnnotationCommonVisualProperty?.(name, value); }
    getCommonVisualProp(name: string): unknown { return this.context?.getAnnotationCommonVisualProperty?.(name); }

    foreach(cb: (p: LegacyPreset) => void) {
        for (const id of this.getExistingIds()) { const v = this.view(id); if (v) cb(v); }
    }

    /** Records of the classes, all of them or only those in use. */
    toObject(usedOnly = false): Record<string, unknown>[] {
        const all = this._reg()?.toRecords?.() ?? [];
        return usedOnly ? all.filter((p: any) => gl()?.presetInUse?.(p.presetID)) : all;
    }

    isUnusedPreset(id: string): boolean { return !gl()?.presetInUse?.(id); }

    import(presets: unknown, _options: unknown = {}): LegacyPreset[] {
        const out: LegacyPreset[] = [];
        for (const p of Array.isArray(presets) ? presets : []) {
            if (this._reg()?.upsert?.(p) >= 0) { const v = this.view((p as any).presetID); if (v) out.push(v); }
        }
        return out;
    }

    // vocabulary
    setVocabulary(spec: any) { return gl()?.setVocabulary?.(spec); }
    extendVocabulary(ownerOrValues: any, values?: any) {
        return Array.isArray(ownerOrValues)
            ? gl()?.extendVocabulary?.(gl()?.vocabulary?.active?.ownerId ?? "", ownerOrValues)
            : gl()?.extendVocabulary?.(ownerOrValues, values);
    }
    get vocabulary(): any { return gl()?.vocabulary?.active ?? null; }
    classValueOf(presetOrId: any): string | undefined {
        return gl()?.classValueOf?.(typeof presetOrId === "string" ? presetOrId : presetOrId?.presetID);
    }
    unusedVocabularyEntries(): unknown[] { return gl()?.unusedVocabularyEntries?.() ?? []; }
    addVocabularyPreset(value: string, presetId?: string, factory?: any): LegacyPreset | undefined {
        return this.view(gl()?.addVocabularyPreset?.(value, {presetId, factoryID: factory?.factoryID ?? factory}));
    }

    randomColorHexString(): string {
        const h = Math.floor(Math.random() * 0xffffff);
        return `#${h.toString(16).padStart(6, "0")}`;
    }

    get unknownPreset(): LegacyPreset | undefined {
        LOG.once("deprecated", "presets.unknownPreset", "[annotations-legacy] presets.unknownPreset: the WebGL engine creates a stand-in class per unknown id instead.");
        return undefined;
    }
}

/** `OSDAnnotations.Layer`: a live view of one layer of one viewer. */
export class LegacyLayer {
    constructor(private readonly _wrapper: any, private readonly _id: string) {}

    private _reg(): any { return this._wrapper.layer?.layers; }
    private _l(): any { return this._reg()?.byId?.(this._id); }

    get id(): string { return this._id; }
    get name(): string { return this._l()?.name ?? this._id; }
    set name(n: string) { this._reg()?.rename?.(this._id, n); }
    get position(): number { return this._l()?.position ?? 0; }
    get visible(): boolean { return this._l()?.visible !== false; }
    set visible(v: boolean) { this._reg()?.setVisible?.(this._id, !!v); }
    get opacity(): number { return this._l()?.opacity ?? 1; }
    set opacity(v: number) { this._reg()?.setOpacity?.(this._id, v); }

    setActive() { this._reg()?.setActive?.(this._id); }
    setVisibility(v: boolean) { this.visible = v; }
    toggleVisibility() { this.visible = !this.visible; }
    getAnnotationCount(): number { return this._wrapper.layer?.stats?.()?.byLayer?.get?.(this._id) ?? 0; }
    getObjects(): any { return this._wrapper.objectsOfLayer(this._id); }
    iterate(cb: (o: any) => void) { this.getObjects().forEach(cb); }
    addObject(o: any) { this._wrapper.setAnnotationLayer(o, this._id); }
    addObjects(list: any[]) { this._wrapper.setAnnotationLayers(list, this._id); }
    removeObject(o: any) { this._wrapper.removeAnnotationFromLayer?.(o); }
    removeObjects(list: any[]) { for (const o of list || []) this.removeObject(o); }
    toObject(): Record<string, unknown> { return {id: this._id, name: this.name, position: this.position}; }
}
