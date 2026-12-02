/**
 * Class vocabulary: the closed set of class values an integration accepts.
 *
 * A platform that stores annotations usually knows which classes exist
 * ("tumor", "stroma", …) and refuses anything else. The owner declares that set
 * here; classes (presets) are matched to it by one of their meta keys, and — when
 * free-form classes are not allowed — an annotation whose class is outside the
 * set is refused before it is committed.
 *
 * One vocabulary at a time: two owners each insisting on a closed set could not
 * both be satisfied by any annotation.
 *
 * Pure: no DOM, no globals — unit-testable in Node.
 */
import type {Preset, PresetRegistry} from "./presets";
import type {GuardChange, GuardResult} from "./guards";

export interface VocabularyEntry {
    /** The class value as the owner's backend knows it. */
    value: string;
    /** Display name; defaults to the value. */
    label?: string;
    color?: string;
}

export interface VocabularySpec {
    ownerId: string;
    /** Preset meta key holding the class value. Default `"category"`. */
    metaKey?: string;
    values: (VocabularyEntry | string)[];
    /** Classes outside the set stay usable. Default false. */
    allowFreeform?: boolean;
    /** A class without a value stays usable. Default true. */
    allowUnclassified?: boolean;
}

export interface ActiveVocabulary {
    readonly ownerId: string;
    readonly metaKey: string;
    readonly values: readonly VocabularyEntry[];
    readonly allowFreeform: boolean;
    readonly allowUnclassified: boolean;
}

const MAX_ENTRIES = 4096;

function entries(values: unknown): VocabularyEntry[] {
    const out: VocabularyEntry[] = [];
    const seen = new Set<string>();
    for (const v of Array.isArray(values) ? values.slice(0, MAX_ENTRIES) : []) {
        const e: any = typeof v === "string" ? {value: v} : v;
        if (!e || typeof e.value !== "string" || !e.value.length || e.value.length > 256 || seen.has(e.value)) continue;
        seen.add(e.value);
        const entry: VocabularyEntry = {value: e.value};
        if (typeof e.label === "string") entry.label = e.label.slice(0, 256);
        if (typeof e.color === "string") entry.color = e.color.slice(0, 32);
        out.push(entry);
    }
    return out;
}

export class Vocabulary {
    private _active: ActiveVocabulary | null = null;
    private readonly _listeners = new Set<() => void>();

    constructor(private presets: PresetRegistry) {}

    get active(): ActiveVocabulary | null {
        return this._active;
    }

    /** Declare the vocabulary. Returns the function that withdraws it. */
    set(spec: VocabularySpec): () => void {
        if (!spec || typeof spec.ownerId !== "string" || !spec.ownerId) throw new Error("annotations-gl: a vocabulary needs an owner id");
        if (this._active && this._active.ownerId !== spec.ownerId) {
            throw new Error(`annotations-gl: a vocabulary is already set by '${this._active.ownerId}'`);
        }
        const mine: ActiveVocabulary = Object.freeze({
            ownerId: spec.ownerId,
            metaKey: typeof spec.metaKey === "string" && spec.metaKey ? spec.metaKey.slice(0, 64) : "category",
            values: Object.freeze(entries(spec.values)),
            allowFreeform: spec.allowFreeform === true,
            allowUnclassified: spec.allowUnclassified !== false,
        });
        this._active = mine;
        this._emit();
        return () => {
            if (this._active?.ownerId !== mine.ownerId) return;
            this._active = null;
            this._emit();
        };
    }

    /** Add values to the owner's vocabulary (a backend that learns classes over time). */
    extend(ownerId: string, values: (VocabularyEntry | string)[]): boolean {
        const cur = this._active;
        if (!cur || cur.ownerId !== ownerId) return false;
        const known = new Set(cur.values.map(v => v.value));
        const added = entries(values).filter(v => !known.has(v.value));
        if (!added.length) return true;
        this._active = Object.freeze({...cur, values: Object.freeze([...cur.values, ...added].slice(0, MAX_ENTRIES))});
        this._emit();
        return true;
    }

    /** The class value of a preset under the active vocabulary (undefined = unclassified). */
    classValueOf(preset: Preset | undefined): string | undefined {
        if (!preset || !this._active) return undefined;
        const v = preset.meta?.[this._active.metaKey]?.value;
        return v === undefined || v === null || v === "" ? undefined : String(v);
    }

    /** May annotations use this preset. */
    allows(preset: Preset | undefined): boolean {
        const voc = this._active;
        if (!voc || voc.allowFreeform) return true;
        const value = this.classValueOf(preset);
        if (value === undefined) return voc.allowUnclassified;
        return voc.values.some(v => v.value === value);
    }

    /** Vocabulary entries no preset stands for yet. */
    unused(): VocabularyEntry[] {
        const voc = this._active;
        if (!voc) return [];
        const used = new Set(this.presets.all().map(p => this.classValueOf(p)));
        return voc.values.filter(v => !used.has(v.value));
    }

    /** The preset standing for a class value, created when missing. Null for a value outside the vocabulary. */
    /**
     * The class standing for a vocabulary value, created when missing. `opts`
     * shape a class that has to be created: a platform's own class id
     * (`presetId`), its default shape (`factoryID`) and colour.
     */
    presetFor(value: string, opts: {presetId?: string; factoryID?: string; color?: string} = {}): Preset | null {
        const voc = this._active;
        if (!voc) return null;
        const entry = voc.values.find(v => v.value === value);
        if (!entry) return null;
        const existing = this.presets.all().find(p => this.classValueOf(p) === value);
        if (existing) return existing;
        const color = opts.color ?? entry.color ?? "#808080";
        let preset: Preset;
        if (typeof opts.presetId === "string" && opts.presetId && !this.presets.byId(opts.presetId)) {
            this.presets.upsert({presetID: opts.presetId, color, factoryID: opts.factoryID ?? "polygon",
                meta: {category: {name: "Category", value: entry.label ?? entry.value}}});
            preset = this.presets.byId(opts.presetId)!;
        } else {
            preset = this.presets.create(color, entry.label ?? entry.value, opts.factoryID ?? "polygon");
        }
        if (voc.metaKey !== "category") {
            this.presets.update(preset.presetID, {meta: {...preset.meta, [voc.metaKey]: {value: entry.value}}});
        } else if (entry.label && entry.label !== entry.value) {
            // The category value is the class value; the label must not replace it.
            this.presets.update(preset.presetID, {meta: {...preset.meta, category: {name: entry.label, value: entry.value}}});
        }
        return preset;
    }

    /** The guard enforcing a closed vocabulary; `reason` is asked for translated text. */
    guard(reason: () => string): (change: GuardChange) => GuardResult {
        return change => {
            if (change.kind === "delete" || !change.after) return true;
            // Only a change of class is judged: an annotation already carrying a foreign class stays editable.
            if (change.before && change.before.presetId === change.after.presetId) return true;
            return this.allows(this.presets.byId(change.after.presetId)) ? true : {reason: reason()};
        };
    }

    on(fn: () => void): () => void {
        this._listeners.add(fn);
        return () => this._listeners.delete(fn);
    }

    private _emit() {
        for (const fn of Array.from(this._listeners)) fn();
    }
}
