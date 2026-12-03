/**
 * Row model of the annotation list.
 *
 * The list may stand for millions of annotations, so rows are never
 * materialised: the model is a short list of segments — a header row, or a run
 * of annotation ids held in a typed array — and a row is computed from its
 * index when the list asks for it. Building costs one pass over a layer's
 * listing; reading a row costs a binary search over the segments.
 *
 * Pure: no DOM, no globals — unit-testable in Node.
 */

/** A class with at least this many annotations on one level folds into a single group row. */
export const GROUP_MIN = 50;

export type Row =
    | {kind: "layer"; layerId: string; count: number}
    | {kind: "group"; key: string; layerId: string | undefined; presetIndex: number; count: number; expanded: boolean}
    | {kind: "annotation"; id: number; depth: number}
    | {kind: "more"};

export interface Listing {
    /** Runtime ids, bottom of the stack first. */
    ids: Uint32Array;
    /** Class index per id. */
    presets: Uint16Array;
}

export interface BoardInput {
    /** Layers bottom to top; null when the deployment has layers switched off. */
    layers: {id: string; collapsed: boolean}[] | null;
    listing(layerId: string | undefined): Listing;
    /** Keys of group rows the user unfolded. */
    expandedGroups: ReadonlySet<string>;
    groupMin?: number;
}

interface Segment {
    start: number;
    count: number;
    /** A header row, or … */
    row?: Row;
    /** … a run of annotation ids, shown top of the stack first. */
    ids?: Uint32Array;
    depth?: number;
}

export const groupKey = (layerId: string | undefined, presetIndex: number) => `${layerId ?? ""}\u0000${presetIndex}`;

export class BoardModel {
    private _segments: Segment[] = [];
    private _total = 0;
    /** Members of each group row, built when the model is. */
    private readonly _groups = new Map<string, Uint32Array>();

    get rowCount(): number { return this._total; }

    private _push(seg: Omit<Segment, "start">) {
        if (!seg.count) return;
        this._segments.push({...seg, start: this._total});
        this._total += seg.count;
    }

    private _reset() {
        this._segments = [];
        this._total = 0;
        this._groups.clear();
    }

    /** The layered view: layers top to bottom, each with its annotations top to bottom. */
    build(input: BoardInput) {
        this._reset();
        const min = Math.max(2, input.groupMin ?? GROUP_MIN);
        if (!input.layers) {
            this._level(undefined, input.listing(undefined), 0, input.expandedGroups, min);
            return;
        }
        for (let i = input.layers.length - 1; i >= 0; i--) {
            const layer = input.layers[i];
            const listing = input.listing(layer.id);
            this._push({count: 1, row: {kind: "layer", layerId: layer.id, count: listing.ids.length}});
            if (!layer.collapsed) this._level(layer.id, listing, 1, input.expandedGroups, min);
        }
    }

    private _level(layerId: string | undefined, listing: Listing, depth: number, expanded: ReadonlySet<string>, min: number) {
        const {ids, presets} = listing;
        const n = ids.length;
        if (!n) return;
        const counts = new Map<number, number>();
        for (let i = 0; i < n; i++) counts.set(presets[i], (counts.get(presets[i]) ?? 0) + 1);
        let grouped = 0;
        for (const c of counts.values()) if (c >= min) grouped += c;
        if (!grouped) {
            this._push({count: n, ids, depth});
            return;
        }
        // Large classes become one row each; what remains is listed one by one.
        const fill = new Map<number, {members: Uint32Array; at: number}>();
        for (const [preset, c] of counts) if (c >= min) fill.set(preset, {members: new Uint32Array(c), at: 0});
        const singles = new Uint32Array(n - grouped);
        let k = 0;
        for (let i = 0; i < n; i++) {
            const g = fill.get(presets[i]);
            if (g) g.members[g.at++] = ids[i]; else singles[k++] = ids[i];
        }
        for (const [preset, g] of fill) {
            const key = groupKey(layerId, preset);
            const open = expanded.has(key);
            this._groups.set(key, g.members);
            this._push({count: 1, row: {kind: "group", key, layerId, presetIndex: preset, count: g.members.length, expanded: open}});
            if (open) this._push({count: g.members.length, ids: g.members, depth: depth + 1});
        }
        this._push({count: singles.length, ids: singles, depth});
    }

    /** The flat view of a search: its matches, top of the stack first, and a note when there are more. */
    buildSearch(ids: ArrayLike<number>, more: boolean) {
        this._reset();
        this._push({count: ids.length, ids: Uint32Array.from(ids as ArrayLike<number>), depth: 0});
        if (more) this._push({count: 1, row: {kind: "more"}});
    }

    private _segmentAt(index: number): Segment | undefined {
        let lo = 0, hi = this._segments.length - 1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            const s = this._segments[mid];
            if (index < s.start) hi = mid - 1;
            else if (index >= s.start + s.count) lo = mid + 1;
            else return s;
        }
        return undefined;
    }

    rowAt(index: number): Row | undefined {
        const s = this._segmentAt(index);
        if (!s) return undefined;
        if (s.row) return s.row;
        // A run is stored bottom first and shown top first.
        return {kind: "annotation", id: s.ids![s.count - 1 - (index - s.start)], depth: s.depth ?? 0};
    }

    /** Members of a group row (bottom of the stack first). */
    groupMembers(key: string): Uint32Array {
        return this._groups.get(key) ?? new Uint32Array(0);
    }

    /** Row index of an annotation that has a row of its own, or -1. One pass over the runs. */
    indexOf(id: number): number {
        for (const s of this._segments) {
            if (!s.ids) continue;
            const at = s.ids.indexOf(id);
            if (at >= 0) return s.start + (s.count - 1 - at);
        }
        return -1;
    }

    /** Ids of the annotation rows between two row indices, both included, in list order. */
    idsBetween(a: number, b: number): number[] {
        const from = Math.max(0, Math.min(a, b)), to = Math.min(this._total - 1, Math.max(a, b));
        const out: number[] = [];
        for (const s of this._segments) {
            if (!s.ids || s.start > to || s.start + s.count <= from) continue;
            const lo = Math.max(from, s.start) - s.start, hi = Math.min(to, s.start + s.count - 1) - s.start;
            for (let i = lo; i <= hi; i++) out.push(s.ids[s.count - 1 - i]);
        }
        return out;
    }
}

/**
 * Map a scroll position onto more rows than an element can be tall. Browsers
 * cap an element's height (Firefox at about 17 million pixels), which a
 * million 28-pixel rows exceeds: past `maxHeight` the scrollbar covers the
 * rows proportionally instead of one to one.
 */
export function virtualWindow(o: {rowCount: number; rowHeight: number; viewport: number; scrollTop: number; maxHeight: number; overscan?: number}):
    {domHeight: number; first: number; last: number; offset: number} {
    const full = o.rowCount * o.rowHeight;
    const domHeight = Math.min(full, Math.max(o.maxHeight, o.viewport));
    const scrollable = Math.max(0, domHeight - o.viewport);
    const scale = scrollable > 0 && full > domHeight ? (full - o.viewport) / scrollable : 1;
    const top = Math.max(0, Math.min(Math.max(0, full - o.viewport), o.scrollTop * scale));
    const overscan = o.overscan ?? 4;
    const first = Math.max(0, Math.floor(top / o.rowHeight) - overscan);
    const last = Math.min(o.rowCount - 1, Math.ceil((top + o.viewport) / o.rowHeight) + overscan);
    // Where row `first` sits inside the scrolled element so that it lines up with the viewport.
    return {domHeight, first, last, offset: first * o.rowHeight - top + o.scrollTop};
}
