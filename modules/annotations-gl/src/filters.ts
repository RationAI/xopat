/**
 * Declarative annotation filters.
 *
 * A filter says which annotations stay visible, as data: "these classes",
 * "this author", "inside this rectangle". Because it is data it can be read
 * back, stored with a recording or a session, and restored — which an opaque
 * predicate cannot. An annotation shows only when it passes every filter.
 *
 * Filters are one visibility owner among several (`layer.hide`/`show`, groups,
 * class visibility); they never un-hide what another owner hid.
 *
 * Pure: no DOM, no globals — unit-testable in Node.
 */
import type {Bounds} from "./types";

export type FilterType = "preset" | "kind" | "author" | "id" | "uid" | "group" | "layer" | "rect" | "plane";

export interface AnnotationFilterSpec {
    /** Caller's handle for the filter; a later spec with the same id replaces it. */
    id: string;
    type: FilterType;
    /**
     * Accepted values (class ids, kind ids, author ids or names, annotation ids, group names, layer ids,
     * focal-plane indices — an annotation on every plane passes a `plane` filter).
     */
    values?: (string | number)[];
    /** `rect` only: the rectangle, image px. */
    rect?: {x: number; y: number; width: number; height: number};
    /**
     * `rect` only: keep annotations whose bounding box `intersect`s the
     * rectangle (default) or lies entirely within it (`contain`).
     */
    mode?: "intersect" | "contain";
}

const TYPES = new Set<FilterType>(["preset", "kind", "author", "id", "uid", "group", "layer", "rect", "plane"]);
const MAX_VALUES = 100_000;
const fin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * Filter types of the fabric annotation module, as stored in recordings and
 * sessions written before the engine switch: `presetName` (class id),
 * `factoryType` (factory id = kind id), `instanceId` (`#<incrementId>`),
 * `boundingRect` (contained in a rectangle), and a single `value` in place of
 * `values`. Translated, never dropped silently.
 */
function fromLegacy(f: any): any {
    if (!f || typeof f !== "object") return f;
    const values = Array.isArray(f.values) ? f.values : f.value !== undefined && f.value !== null ? [f.value] : undefined;
    switch (f.type) {
        case "presetName": return {...f, type: "preset", values};
        case "factoryType": return {...f, type: "kind", values};
        case "instanceId": return {...f, type: "id", values: values?.map((v: unknown) => {
            const n = Number(String(v).replace(/^#/, ""));
            return Number.isFinite(n) ? n : v;
        })};
        case "boundingRect": return {...f, type: "rect", rect: f.rect || f.value, mode: "contain"};
    }
    return values && !Array.isArray(f.values) && f.type !== "rect" ? {...f, values} : f;
}

/** Untrusted input → specs (invalid ones dropped, later ids win). */
export function normalizeFilters(input: unknown): AnnotationFilterSpec[] {
    const byId = new Map<string, AnnotationFilterSpec>();
    for (const raw of Array.isArray(input) ? input.slice(0, 256) : []) {
        const f: any = fromLegacy(raw);
        if (!f || typeof f !== "object" || !TYPES.has(f.type)) continue;
        const id = typeof f.id === "string" && f.id ? f.id.slice(0, 128) : fin(f.id) ? String(f.id) : `${f.type}`;
        if (f.type === "rect") {
            const r = f.rect;
            if (!r || !fin(r.x) || !fin(r.y) || !fin(r.width) || !fin(r.height)) continue;
            const spec: AnnotationFilterSpec = {id, type: "rect", rect: {x: r.x, y: r.y, width: r.width, height: r.height}};
            if (f.mode === "contain") spec.mode = "contain";
            byId.set(id, spec);
            continue;
        }
        if (!Array.isArray(f.values)) continue;
        const values: (string | number)[] = [];
        for (const v of f.values.slice(0, MAX_VALUES)) {
            if (typeof v === "string") values.push(v.slice(0, 256));
            else if (fin(v)) values.push(v);
        }
        byId.set(id, {id, type: f.type, values});
    }
    return Array.from(byId.values());
}

/** What the evaluator needs to know about one annotation. */
export interface FilterSubject {
    presetId: string;
    kind: string;
    id: number;
    uid?: string | number;
    group?: string;
    layerId?: string;
    author?: {id?: string | number; name?: string};
    bbox: Bounds;
    /** Focal planes `[first, last]`; absent = every plane. */
    zRange?: readonly [number, number];
}

/** Compiled filters: `passes(subject)` is false when any filter rejects it. */
export function compileFilters(specs: AnnotationFilterSpec[]): {passes(s: FilterSubject): boolean; needsAuthor: boolean; empty: boolean} {
    const tests: ((s: FilterSubject) => boolean)[] = [];
    let needsAuthor = false;
    for (const f of specs) {
        if (f.type === "rect") {
            const r = f.rect!;
            const minX = Math.min(r.x, r.x + r.width), maxX = Math.max(r.x, r.x + r.width);
            const minY = Math.min(r.y, r.y + r.height), maxY = Math.max(r.y, r.y + r.height);
            if (f.mode === "contain") {
                tests.push(s => s.bbox.minX >= minX && s.bbox.maxX <= maxX && s.bbox.minY >= minY && s.bbox.maxY <= maxY);
            } else {
                tests.push(s => !(s.bbox.maxX < minX || s.bbox.minX > maxX || s.bbox.maxY < minY || s.bbox.minY > maxY));
            }
            continue;
        }
        if (f.type === "plane") {
            const planes = (f.values || []).filter((v): v is number => Number.isInteger(v));
            tests.push(s => !s.zRange || planes.some(z => z >= s.zRange![0] && z <= s.zRange![1]));
            continue;
        }
        const set = new Set((f.values || []).map(String));
        switch (f.type) {
            case "preset": tests.push(s => set.has(s.presetId)); break;
            case "kind": tests.push(s => set.has(s.kind)); break;
            case "id": tests.push(s => set.has(String(s.id))); break;
            case "uid": tests.push(s => s.uid !== undefined && set.has(String(s.uid))); break;
            case "group": tests.push(s => s.group !== undefined && set.has(s.group)); break;
            case "layer": tests.push(s => s.layerId !== undefined && set.has(s.layerId)); break;
            case "author":
                needsAuthor = true;
                tests.push(s => (s.author?.id !== undefined && set.has(String(s.author.id)))
                    || (s.author?.name !== undefined && set.has(s.author.name)));
                break;
        }
    }
    return {
        needsAuthor,
        empty: tests.length === 0,
        passes(s) {
            for (const t of tests) if (!t(s)) return false;
            return true;
        },
    };
}

/** Specs with one added (a spec with the same id is replaced). */
export function withFilter(specs: AnnotationFilterSpec[], spec: unknown): AnnotationFilterSpec[] {
    return normalizeFilters([...specs, spec]);
}

/** Specs without the one carrying `id`. */
export function withoutFilter(specs: AnnotationFilterSpec[], id: string): AnnotationFilterSpec[] {
    return specs.filter(f => f.id !== id);
}

/** Owner the user's own filter UI speaks for. */
export const FILTER_USER_OWNER = "user";

/**
 * Filters kept per owner. Every owner's filters apply at once (an annotation
 * must pass all of them), so a recorder restoring its filters and the user
 * filtering in a panel never overwrite each other's.
 */
export class OwnedFilters {
    private readonly _byOwner = new Map<string, AnnotationFilterSpec[]>();

    private static key(owner: unknown): string {
        return typeof owner === "string" && owner ? owner : FILTER_USER_OWNER;
    }

    /** Replace one owner's filters. Returns them normalized. */
    set(specs: unknown, owner?: string): AnnotationFilterSpec[] {
        const key = OwnedFilters.key(owner);
        const list = normalizeFilters(specs);
        if (list.length) this._byOwner.set(key, list); else this._byOwner.delete(key);
        return this.get(key);
    }

    /** One owner's filters (a copy). */
    get(owner?: string): AnnotationFilterSpec[] {
        return JSON.parse(JSON.stringify(this._byOwner.get(OwnedFilters.key(owner)) ?? []));
    }

    add(spec: unknown, owner?: string): AnnotationFilterSpec[] {
        return this.set(withFilter(this._byOwner.get(OwnedFilters.key(owner)) ?? [], spec), owner);
    }

    /** False when the owner has no filter with that id. */
    remove(id: string, owner?: string): boolean {
        const cur = this._byOwner.get(OwnedFilters.key(owner)) ?? [];
        if (!cur.some(f => f.id === id)) return false;
        this.set(withoutFilter(cur, id), owner);
        return true;
    }

    /** Drop one owner's filters (default `"user"`). False when it had none. */
    clear(owner?: string): boolean {
        return this._byOwner.delete(OwnedFilters.key(owner));
    }

    /** Owners that have filters. */
    owners(): string[] {
        return Array.from(this._byOwner.keys());
    }

    /** Every owner's filters together (what decides visibility). */
    all(): AnnotationFilterSpec[] {
        const out: AnnotationFilterSpec[] = [];
        for (const list of this._byOwner.values()) out.push(...list);
        return out;
    }

    get empty(): boolean {
        return this._byOwner.size === 0;
    }
}
