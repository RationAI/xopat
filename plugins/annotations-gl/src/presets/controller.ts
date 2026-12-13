import type {Button, GL, Host, Preset} from "../env";
import {shortcutLabel, toast} from "../env";

/** One row of a class picker. */
export interface PresetRow {
    id: string;
    name: string;
    color: string;
    /** Key bound to the class's slot, if any. */
    slotKey: string | null;
    /** Not preferred in the current context. */
    dimmed: boolean;
    /** Outside the shown group: listed apart, de-emphasised. */
    other: boolean;
}

/** A named set of classes the pickers can be narrowed to. */
export interface PresetGroup {
    id: string;
    name: string;
    presetIds: string[];
}

/** Which group of classes the pickers show; the rest are listed apart as "other". */
export interface PresetScope {
    groups: PresetGroup[];
    /** The group shown, null for every group. */
    selected: string | null;
    /** The user picked a group (null: all) in a picker. */
    onSelect?(groupId: string | null): void;
}

const PALETTE = ["#e53935", "#1e88e5", "#43a047", "#fb8c00", "#8e24aa", "#00acc1", "#fdd835", "#6d4c41", "#d81b60", "#3949ab"];

export const CLASS_SLOTS = 9;
export const slotShortcutId = (kind: "select" | "assign", n: number) => `annotations-gl.class.${kind}.${n}`;

/**
 * Everything the class UI does to the engine, in one place: which class is on
 * which mouse button, creating and editing classes, and the gate a deployment
 * puts on that (`enablePresetModify`). Views only render and report intent.
 */
export class PresetController {
    private readonly _preferred = new Set<string>();
    private _scope: PresetScope | null = null;
    private readonly _listeners = new Set<() => void>();

    constructor(private readonly host: Host) {
        const gl = host.gl;
        const changed = () => this._emit();
        host.onDispose(gl.presets.on(changed));
        gl.addHandler("preset-select", changed);
        gl.addHandler("vocabulary-changed", changed);
        gl.addHandler("state", changed);
        host.onDispose(() => {
            gl.removeHandler("preset-select", changed);
            gl.removeHandler("vocabulary-changed", changed);
            gl.removeHandler("state", changed);
        });
    }

    private get gl(): GL { return this.host.gl; }

    /** Called when classes, their bindings or the editing switch changed. */
    on(fn: () => void): () => void {
        this._listeners.add(fn);
        return () => this._listeners.delete(fn);
    }

    private _emit() {
        for (const fn of Array.from(this._listeners)) fn();
    }

    // ------------------------------------------------------------ reading

    all(): Preset[] {
        return this.gl.presets.all();
    }

    /** Display name; a class without one reads "Unnamed class". */
    nameOf(p: Preset | undefined): string {
        const v = p?.meta?.category?.value;
        return v === undefined || v === null || v === "" ? this.host.t("presets.unnamed") : String(v);
    }

    boundId(button: Button): string | null {
        return this.gl.boundPresetId(button);
    }

    get enabled(): boolean {
        return this.gl.editingEnabled && this.gl.interactionEnabled && this.gl.visible;
    }

    /** Classes in picker order: those of the shown group first, then the others. Slots follow it. */
    ordered(): Preset[] {
        const all = this.all();
        if (!this._scope) return all;
        return [...all.filter(p => !this.isOther(p.presetID)), ...all.filter(p => this.isOther(p.presetID))];
    }

    rows(): PresetRow[] {
        return this.ordered().map((p, i) => ({
            id: p.presetID,
            name: this.nameOf(p),
            color: p.color,
            slotKey: i < CLASS_SLOTS ? shortcutLabel(slotShortcutId("select", i + 1)) : null,
            dimmed: this.isUnpreferred(p.presetID),
            other: this.isOther(p.presetID),
        }));
    }

    // ------------------------------------------------------------ binding

    /**
     * Put a class on a mouse button. A plain pick never unbinds — a stray click
     * on the class already in use must not leave the button empty; `toggle`
     * (the explicit glyph buttons) releases it.
     */
    bind(id: string, button: Button, options: {toggle?: boolean} = {}): boolean {
        if (!this.enabled || !this.gl.presets.byId(id)) return false;
        if (this.boundId(button) === id) {
            if (!options.toggle) return false;
            this.gl.setActivePreset(null, button);
            return true;
        }
        this.gl.setActivePreset(id, button);
        return true;
    }

    /** The class drawing uses for a button, binding the first (or a new) one when none is bound. */
    ensureBound(button: Button = "primary"): string | null {
        const bound = this.boundId(button);
        if (bound) return bound;
        const first = this.all()[0] ?? (this.host.presetModify ? this.create() : undefined);
        if (!first) return null;
        this.gl.setActivePreset(first.presetID, button);
        return first.presetID;
    }

    // ------------------------------------------------------------ preferred classes

    /** Classes an integration wants offered first; the others are dimmed in pickers. Empty = no preference. */
    setPreferred(ids: Iterable<string>) {
        this._preferred.clear();
        for (const id of ids) this._preferred.add(id);
        this._emit();
    }

    addPreferred(id: string) {
        this._preferred.add(id);
        this._emit();
    }

    removePreferred(id: string) {
        if (this._preferred.delete(id)) this._emit();
    }

    isUnpreferred(id: string): boolean {
        return this._preferred.size > 0 && !this._preferred.has(id);
    }

    // ------------------------------------------------------------ groups

    get scope(): PresetScope | null {
        return this._scope;
    }

    /** Narrow the pickers to a group of classes; null lists every class as one. */
    setScope(scope: PresetScope | null) {
        this._scope = scope ? {...scope, groups: scope.groups.filter(g => g && typeof g.id === "string")} : null;
        this._emit();
    }

    /** Show another group (null: all of them), as the user's pick. */
    selectGroup(groupId: string | null) {
        const scope = this._scope;
        if (!scope || scope.selected === groupId) return;
        if (groupId !== null && !scope.groups.some(g => g.id === groupId)) return;
        scope.selected = groupId;
        scope.onSelect?.(groupId);
        this._emit();
    }

    /** Outside the shown group (or, showing all, outside every group). */
    isOther(id: string): boolean {
        const scope = this._scope;
        if (!scope) return false;
        const groups = scope.selected === null ? scope.groups : scope.groups.filter(g => g.id === scope.selected);
        return !groups.some(g => g.presetIds.includes(id));
    }

    // ------------------------------------------------------------ vocabulary

    /** A closed class vocabulary is in force: classes come from its list, not from free text. */
    get vocabularyLocked(): boolean {
        const v = this.gl.vocabulary.active;
        return !!v && !v.allowFreeform;
    }

    /** Fields of a class the connected service owns: not editable here. */
    lockOf(p: Preset): {title: boolean; metaKeys: Set<string>; reason: string} {
        const v = this.gl.vocabulary.active;
        if (!v || v.allowFreeform || this.gl.classValueOf(p.presetID) === undefined) {
            return {title: false, metaKeys: new Set(), reason: ""};
        }
        return {title: true, metaKeys: new Set([v.metaKey]), reason: this.host.t("presets.vocabularyLocked")};
    }

    // ------------------------------------------------------------ editing

    create(): Preset | undefined {
        if (!this.host.presetModify) return undefined;
        return this.gl.presets.create(PALETTE[this.gl.presets.all().length % PALETTE.length], "");
    }

    addFromVocabulary(value: string): Preset | undefined {
        if (!this.host.presetModify) return undefined;
        const id = this.gl.addVocabularyPreset(value);
        return id ? this.gl.presets.byId(id) : undefined;
    }

    /** Change a colour (`color`), the name (`category`) or one meta value. The drawing shape is the toolbar's tool, never a class property. */
    updateField(id: string, field: string, value: string): boolean {
        if (!this.host.presetModify || field === "objectFactory" || field === "factoryID") return false;
        const p = this.gl.presets.byId(id);
        if (!p) return false;
        if (field === "color") return this.gl.presets.update(id, {color: value});
        if (field === "category") return this.gl.presets.update(id, {name: value});
        if (!p.meta[field]) return false;
        return this.gl.presets.update(id, {meta: {...p.meta, [field]: {...p.meta[field], value}}});
    }

    /** The key of the new field, or null (a toast says why). */
    addMeta(id: string, name: string): string | null {
        if (!this.host.presetModify) return null;
        const key = this.gl.presets.addMeta(id, name, "");
        if (!key) toast(this.host.t("errors.metaCreateFail", {name}), "error");
        return key;
    }

    removeMeta(id: string, key: string): boolean {
        if (!this.host.presetModify) return false;
        const ok = this.gl.presets.removeMeta(id, key);
        if (!ok) toast(this.host.t("errors.metaDeleteFail"), "error");
        return ok;
    }

    /** Make a class a region-of-interest class: its annotations count others inside them. */
    setRoi(id: string, on: boolean): boolean {
        if (!this.host.presetModify) return false;
        const ok = this.gl.presets.setRoi(id, on);
        if (!ok) toast(this.host.t("errors.metaCreateFail", {name: this.host.t("presets.roi")}), "error");
        return ok;
    }

    /** A class still worn by annotations stays: removing it would leave them without one. */
    remove(id: string): boolean {
        if (!this.host.presetModify) return false;
        const ok = !this.gl.presetInUse(id) && this.gl.presets.remove(id);
        if (!ok) toast(this.host.t("errors.presetRemoveFail"), "error");
        return ok;
    }
}
