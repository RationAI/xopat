/**
 * Presets (annotation classes) and layers.
 *
 * Both are addressed on the GPU by a small integer index, so both registries
 * hand out stable indices and never reuse one: a removed preset/layer keeps its
 * slot as a tombstone.
 */
import type {LayerRecord, MetaEntry, MetaPrimitive, PresetRecord} from "./types";
import {KINDS} from "./kinds";

type Listener = () => void;

class Emitter {
    private _l = new Set<Listener>();
    on(fn: Listener): () => void { this._l.add(fn); return () => this._l.delete(fn); }
    protected emit() { for (const fn of Array.from(this._l)) fn(); }
}

const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
const RGB = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*[\d.]+\s*)?\)$/i;

/** Validated colour as `#rrggbb`, or null. */
export function normalizeColor(v: unknown): string | null {
    if (typeof v !== "string") return null;
    const s = v.trim();
    if (HEX.test(s)) {
        if (s.length === 4) return "#" + s.slice(1).split("").map(c => c + c).join("").toLowerCase();
        return s.toLowerCase();
    }
    const m = RGB.exec(s);
    if (m) {
        const c = [m[1], m[2], m[3]].map(x => Math.min(255, parseInt(x, 10)));
        return "#" + c.map(x => x.toString(16).padStart(2, "0")).join("");
    }
    return null;
}

export function colorBytes(hex: string): [number, number, number] {
    const n = parseInt(hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const isPrimitive = (v: unknown): v is MetaPrimitive =>
    v === null || typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v));

const MAX_META_KEYS = 64;
const MAX_STRING = 4096;

/** Untrusted meta → `{key: {name?, value}}` with primitive values only. */
export function sanitizeMeta(v: unknown): Record<string, MetaEntry> | undefined {
    if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
    const out: Record<string, MetaEntry> = {};
    let n = 0;
    for (const [k, raw] of Object.entries(v as Record<string, unknown>)) {
        if (n >= MAX_META_KEYS || k.length > 256 || k === "__proto__" || k === "constructor" || k === "prototype") continue;
        let entry: MetaEntry | null = null;
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
            const val = (raw as any).value;
            const name = (raw as any).name;
            if (isPrimitive(val)) {
                entry = {value: typeof val === "string" ? val.slice(0, MAX_STRING) : val};
                if (typeof name === "string") entry.name = name.slice(0, 256);
            }
        } else if (isPrimitive(raw)) {
            entry = {value: typeof raw === "string" ? raw.slice(0, MAX_STRING) : raw};
        }
        if (entry) { out[k] = entry; n++; }
    }
    return n ? out : undefined;
}

export interface Preset extends PresetRecord {
    index: number;
    removed?: boolean;
    /** Display state of the class, not part of the saved preset: false hides its annotations. */
    visible?: boolean;
    /** 0..1, multiplies the opacity of its annotations. Display state, not saved. */
    opacity?: number;
}

export const FALLBACK_COLOR = "#808080";

let presetCounter = 0;
export function newPresetId(): string {
    return `glp_${Date.now().toString(36)}_${(presetCounter++).toString(36)}`;
}

/** Module-wide preset registry (presets are not per slide). */
/** `meta.role` value of a class whose annotations are regions of interest. */
export const ROI_ROLE = "roi";

export function presetIsRoi(p: {meta?: Record<string, MetaEntry>} | undefined | null): boolean {
    return p?.meta?.role?.value === ROI_ROLE;
}

export class PresetRegistry extends Emitter {
    private _list: Preset[] = [];
    private _byId = new Map<string, Preset>();
    /** Bumped on every change, so GPU tables know when to re-upload. */
    revision = 0;
    /**
     * Persistence of explicit class edits (set by the module). `guard` may veto
     * an update or removal before it happens; `mirror` runs after a change.
     * Classes that appear implicitly (an import, a stand-in for an unknown id)
     * do not pass through here.
     */
    hooks: {
        guard?(kind: "update" | "delete", record: PresetRecord): boolean;
        mirror?(kind: "create" | "update" | "delete", record: PresetRecord, before?: PresetRecord): void;
    } = {};

    get size(): number { return this._list.length; }

    all(): Preset[] { return this._list.filter(p => !p.removed); }

    private _record(p: Preset): PresetRecord {
        return {presetID: p.presetID, color: p.color, factoryID: p.factoryID, meta: JSON.parse(JSON.stringify(p.meta || {}))};
    }

    byIndex(i: number): Preset | undefined { return this._list[i]; }

    byId(id: string): Preset | undefined {
        const p = this._byId.get(id);
        return p && !p.removed ? p : undefined;
    }

    /** Preset display name: meta.category value, else the id. */
    nameOf(p: Preset | undefined): string {
        if (!p) return "";
        const v = p.meta?.category?.value;
        return v === undefined || v === null || v === "" ? p.presetID : String(v);
    }

    /** Add or replace from an untrusted record. Returns its index, or -1 if invalid. */
    upsert(raw: unknown): number {
        if (!raw || typeof raw !== "object") return -1;
        const r = raw as any;
        const presetID = typeof r.presetID === "string" && r.presetID.length && r.presetID.length <= 256
            ? r.presetID : (typeof r.presetID === "number" ? String(r.presetID) : null);
        if (!presetID) return -1;
        const color = normalizeColor(r.color) ?? FALLBACK_COLOR;
        const factoryID = KINDS.byId(r.factoryID)?.id ?? "polygon";
        const meta = sanitizeMeta(r.meta) || {};
        const existing = this._byId.get(presetID);
        if (existing) {
            Object.assign(existing, {color, factoryID, meta, removed: false});
            this._changed();
            return existing.index;
        }
        const p: Preset = {presetID, color, factoryID, meta, index: this._list.length};
        if (p.index > 0xffff) throw new Error("Too many presets");
        this._list.push(p);
        this._byId.set(presetID, p);
        this._changed();
        return p.index;
    }

    create(color: string, name: string, factoryID = "polygon"): Preset {
        const idx = this.upsert({
            presetID: newPresetId(),
            color,
            factoryID,
            meta: {category: {name: "Category", value: name}},
        });
        this.hooks.mirror?.("create", this._record(this._list[idx]));
        return this._list[idx];
    }

    /** False when the class does not exist or a persistence guard refused. */
    update(id: string, patch: {color?: string; name?: string; factoryID?: string; meta?: Record<string, MetaEntry>}): boolean {
        const p = this.byId(id);
        if (!p) return false;
        const before = this._record(p);
        if (this.hooks.guard?.("update", before) === false) return false;
        if (patch.color !== undefined) p.color = normalizeColor(patch.color) ?? p.color;
        if (patch.factoryID !== undefined && KINDS.byId(patch.factoryID)) p.factoryID = KINDS.byId(patch.factoryID)!.id;
        if (patch.meta !== undefined) p.meta = sanitizeMeta(patch.meta) || {};
        if (patch.name !== undefined) {
            p.meta = {...p.meta, category: {name: p.meta?.category?.name ?? "Category", value: String(patch.name).slice(0, 256)}};
        }
        this._changed();
        this.hooks.mirror?.("update", this._record(p), before);
        return true;
    }

    /**
     * Add one meta field to a class, leaving the others alone. Returns the key
     * it was stored under (derived from the name, made unique), or null when the
     * class does not exist, the name is empty or a persistence guard refused.
     */
    addMeta(id: string, name: string, value: MetaPrimitive = ""): string | null {
        const p = this.byId(id);
        const label = typeof name === "string" ? name.trim().slice(0, 256) : "";
        if (!p || !label) return null;
        const base = label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "field";
        let key = base;
        for (let n = 2; p.meta && key in p.meta; n++) key = `${base}_${n}`;
        return this.update(id, {meta: {...p.meta, [key]: {name: label, value}}}) && this.byId(id)?.meta?.[key] ? key : null;
    }

    /**
     * Make a class a region-of-interest class (`meta.role = "roi"`): every
     * annotation of it acts as an ROI. False when the class does not exist or
     * a persistence guard refused.
     */
    setRoi(id: string, on: boolean): boolean {
        const p = this.byId(id);
        if (!p) return false;
        if (presetIsRoi(p) === on) return true;
        const meta = {...(p.meta || {})};
        if (on) meta.role = {name: "Role", value: ROI_ROLE};
        else delete meta.role;
        return this.update(id, {meta});
    }

    /** Remove one meta field. `category` is the class name and stays. */
    removeMeta(id: string, key: string): boolean {
        const p = this.byId(id);
        if (!p || key === "category" || !p.meta || !(key in p.meta)) return false;
        const meta = {...p.meta};
        delete meta[key];
        return this.update(id, {meta});
    }

    /**
     * False when the class does not exist or a persistence guard refused.
     * `bookkeeping`: take back a class that came in implicitly (`upsert`, an
     * import) — like its arrival, the removal skips the persistence hooks, so no
     * destination is asked to delete a class it never received.
     */
    remove(id: string, options: {bookkeeping?: boolean} = {}): boolean {
        const p = this._byId.get(id);
        if (!p || p.removed) return false;
        const before = this._record(p);
        const hooked = !options.bookkeeping;
        if (hooked && this.hooks.guard?.("delete", before) === false) return false;
        p.removed = true;
        this._changed();
        if (hooked) this.hooks.mirror?.("delete", before, before);
        return true;
    }

    /** Bring a class back to an earlier state (null = absent) without hooks: a destination refused the change. */
    revertSync(id: string, record: PresetRecord | null) {
        const p = this._byId.get(id);
        if (!record) {
            if (p && !p.removed) { p.removed = true; this._changed(); }
            return;
        }
        this.upsert(record);
    }

    /** Show or hide every annotation of a class, in every viewer. One texel on the GPU. */
    setVisible(id: string, visible: boolean) {
        const p = this.byId(id);
        if (!p || (p.visible !== false) === visible) return;
        p.visible = visible;
        this._changed();
    }

    isVisible(id: string): boolean {
        return this.byId(id)?.visible !== false;
    }

    /** Opacity multiplier (0..1) of every annotation of a class. */
    setOpacity(id: string, opacity: number) {
        const p = this.byId(id);
        if (!p || typeof opacity !== "number" || !Number.isFinite(opacity)) return;
        p.opacity = Math.max(0, Math.min(1, opacity));
        this._changed();
    }

    /** Index for a preset id; creates a grey stand-in for an unknown id. */
    indexFor(id: string | undefined, colorHint?: unknown): number {
        if (id) {
            const p = this._byId.get(id);
            if (p) {
                if (p.removed) { p.removed = false; this._changed(); }
                return p.index;
            }
            return this.upsert({presetID: id, color: normalizeColor(colorHint) ?? FALLBACK_COLOR,
                meta: {category: {name: "Category", value: id}}});
        }
        return this.ensureDefault().index;
    }

    ensureDefault(): Preset {
        const first = this.all()[0];
        return first ?? this.create("#e53935", "Annotation");
    }

    toRecords(indices?: Iterable<number>): PresetRecord[] {
        const list = indices ? Array.from(new Set(indices)).map(i => this._list[i]).filter(Boolean) : this.all();
        return list.map(p => ({presetID: p.presetID, color: p.color, factoryID: p.factoryID, meta: {...p.meta}}));
    }

    private _changed() {
        this.revision++;
        this.emit();
    }
}

export interface Layer extends LayerRecord {
    index: number;
    visible: boolean;
    opacity: number;
    removed?: boolean;
    /** A list shows the layer folded. Display state, not saved. */
    collapsed?: boolean;
}

let layerCounter = 0;
export function newLayerId(): string {
    return `gll_${Date.now().toString(36)}_${(layerCounter++).toString(36)}`;
}

/** What stands in for "the layer" while layers are switched off: index 0, which the GPU treats as visible. */
const NO_LAYER: Layer = Object.freeze({id: "", name: "", position: 0, visible: true, opacity: 1, index: 0}) as Layer;

/** Layers of one viewer's annotation set. At most 255 (GPU index is a byte). */
export class LayerRegistry extends Emitter {
    private _list: Layer[] = [];
    private _byId = new Map<string, Layer>();
    activeId: string | undefined;
    revision = 0;
    /** Layers picked in a list (for bulk actions on whole layers). Display state, not saved. */
    private readonly _selected = new Set<string>();
    /**
     * False when the deployment switched layers off (`"layers": false` in the
     * module's `include.json`): no layer is ever created, every annotation sits
     * in index 0 and has no `layerId`, and nothing about layers is read or written.
     */
    enabled = true;

    get size(): number { return this._list.length; }

    /** Live layers ordered by position (0 = bottom). */
    ordered(): Layer[] {
        return this._list.filter(l => !l.removed).sort((a, b) => a.position - b.position);
    }

    byIndex(i: number): Layer | undefined { return this._list[i]; }

    byId(id: string | undefined): Layer | undefined {
        if (!id) return undefined;
        const l = this._byId.get(id);
        return l && !l.removed ? l : undefined;
    }

    upsert(raw: unknown): number {
        if (!this.enabled) return 0;
        if (!raw || typeof raw !== "object") return -1;
        const r = raw as any;
        const id = typeof r.id === "string" || typeof r.id === "number" ? String(r.id).slice(0, 256) : null;
        if (!id) return -1;
        const name = typeof r.name === "string" ? r.name.slice(0, 256) : id;
        const position = typeof r.position === "number" && Number.isFinite(r.position) ? r.position : this._list.length;
        const visible = r.visible !== false;
        const opacity = typeof r.opacity === "number" && r.opacity >= 0 && r.opacity <= 1 ? r.opacity : 1;
        const existing = this._byId.get(id);
        if (existing) {
            Object.assign(existing, {name, position, removed: false});
            this._changed();
            return existing.index;
        }
        if (this._list.length >= 255) return this.ensureActive().index;
        const l: Layer = {id, name, position, visible, opacity, index: this._list.length};
        this._list.push(l);
        this._byId.set(id, l);
        this._changed();
        return l.index;
    }

    create(name: string): Layer {
        if (!this.enabled) return NO_LAYER;
        const top = this.ordered().reduce((m, l) => Math.max(m, l.position), -1);
        const idx = this.upsert({id: newLayerId(), name, position: top + 1});
        return this._list[idx];
    }

    ensureActive(): Layer {
        if (!this.enabled) return NO_LAYER;
        const active = this.byId(this.activeId);
        if (active) return active;
        const first = this.ordered()[0] ?? this.create("Layer 1");
        this.activeId = first.id;
        return first;
    }

    indexFor(id: string | undefined, record?: unknown): number {
        if (!this.enabled) return 0;
        if (id !== undefined) {
            const l = this._byId.get(String(id));
            if (l) {
                if (l.removed) { l.removed = false; this._changed(); }
                return l.index;
            }
            return this.upsert(record && typeof record === "object" ? {...record as any, id} : {id, name: String(id)});
        }
        return this.ensureActive().index;
    }

    setActive(id: string) {
        if (this.byId(id)) { this.activeId = id; this._changed(); }
    }

    /**
     * Stop adding new annotations to a chosen layer. The next annotation picks
     * (or creates) a layer again, as it does on a fresh slide.
     */
    unsetActive() {
        if (this.activeId === undefined) return;
        this.activeId = undefined;
        this._changed();
    }

    setCollapsed(id: string, collapsed: boolean) {
        const l = this.byId(id);
        if (!l || !!l.collapsed === !!collapsed) return;
        l.collapsed = !!collapsed;
        this._changed();
    }

    /** Pick layers for a bulk action: `replace` (default), `add`, `toggle` or `remove`. */
    select(ids: string[], mode: "replace" | "add" | "toggle" | "remove" = "replace") {
        const sel = this._selected;
        let changed = false;
        if (mode === "replace" && sel.size) { sel.clear(); changed = true; }
        for (const id of ids) {
            if (!this.byId(id)) continue;
            if (mode === "remove" || (mode === "toggle" && sel.has(id))) changed = sel.delete(id) || changed;
            else if (!sel.has(id)) { sel.add(id); changed = true; }
        }
        if (changed) this._changed();
    }

    /** Ids of the picked layers, bottom to top. */
    selected(): string[] {
        return this._selected.size ? this.ordered().filter(l => this._selected.has(l.id)).map(l => l.id) : [];
    }

    isSelected(id: string): boolean {
        return this._selected.has(id);
    }

    rename(id: string, name: string) {
        const l = this.byId(id);
        if (l) { l.name = String(name).slice(0, 256); this._changed(); }
    }

    setVisible(id: string, visible: boolean) {
        const l = this.byId(id);
        if (l) { l.visible = visible; this._changed(); }
    }

    setOpacity(id: string, opacity: number) {
        const l = this.byId(id);
        if (l) { l.opacity = Math.max(0, Math.min(1, opacity)); this._changed(); }
    }

    /** Move a layer one step up (+1) or down (−1) in the stack. */
    move(id: string, dir: 1 | -1) {
        const order = this.ordered();
        const i = order.findIndex(l => l.id === id);
        const j = i + dir;
        if (i < 0 || j < 0 || j >= order.length) return;
        [order[i], order[j]] = [order[j], order[i]];
        order.forEach((l, k) => { l.position = k; });
        this._changed();
    }

    remove(id: string) {
        const l = this._byId.get(id);
        if (!l || l.removed) return;
        l.removed = true;
        this._selected.delete(id);
        if (this.activeId === id) this.activeId = undefined;
        this._changed();
    }

    toRecords(): LayerRecord[] {
        return this.ordered().map(l => ({id: l.id, name: l.name, position: l.position}));
    }

    reset() {
        this._list = [];
        this._byId.clear();
        this._selected.clear();
        this.activeId = undefined;
        this._changed();
    }

    private _changed() {
        this.revision++;
        this.emit();
    }
}

/**
 * Groups: a per-annotation tag owned by an integration ("results of job X"),
 * next to — not instead of — the user's layers. A group is one small integer
 * per annotation, so hiding, counting or dropping a whole group never needs a
 * list of ids. Runtime only: groups are not exported.
 *
 * A group can also be marked not persisted: its annotations are reference data
 * owned by their source (a DICOM archive, a job service), so they are left out
 * of every export — saving the slide must not write them back as the user's.
 */
export class GroupRegistry {
    private readonly _byName = new Map<string, number>();
    private readonly _names: string[] = [""];
    /** Hidden flag per group index. */
    readonly hidden = new Uint8Array(65536);
    /** 1 = annotations of the group are left out of exports. */
    readonly transient = new Uint8Array(65536);

    /** Mark a group (by index) as persisted or not. Index 0 (no group) is always persisted. */
    setPersisted(index: number, persisted: boolean) {
        if (index > 0) this.transient[index] = persisted ? 0 : 1;
    }

    isPersisted(index: number): boolean {
        return !this.transient[index];
    }

    /** Index of a group, created on first use. 0 for no / an invalid name. */
    indexFor(name: unknown): number {
        if (typeof name !== "string" || !name.length || name.length > 128) return 0;
        let i = this._byName.get(name);
        if (i !== undefined) return i;
        if (this._names.length >= 65536) return 0;
        i = this._names.length;
        this._names.push(name);
        this._byName.set(name, i);
        return i;
    }

    /** Index of an existing group, or 0. */
    indexOf(name: string): number {
        return this._byName.get(name) ?? 0;
    }

    nameOf(index: number): string | undefined {
        return index > 0 ? this._names[index] : undefined;
    }

    names(): string[] {
        return this._names.slice(1);
    }

    reset() {
        this._byName.clear();
        this._names.length = 1;
        this.hidden.fill(0);
        this.transient.fill(0);
    }
}
