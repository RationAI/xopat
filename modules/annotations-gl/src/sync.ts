/**
 * Per-item persistence: mirrors committed edits to the IO pipeline's
 * `crud:annotation` resource, one create / update / delete per annotation.
 *
 * The layer stays the owner of local state and of undo: a change is applied
 * locally as one step (any number of annotations), then each record is
 * dispatched to whatever destination a deployment bound. This class is the
 * only place that knows the resource façade (`IOResource`, `src/types/io.d.ts`):
 *
 *  - before a change, `probe` asks the pipeline's own guards (role capability
 *    gates, a platform's lock rules) — together with the module's local guards
 *    that is the single refusal path;
 *  - after it, `mirror` dispatches; a destination that refuses later gets the
 *    one record rolled back locally (`inverseApply`);
 *  - the id a destination assigns comes back through `settled` and becomes the
 *    annotation's `uid`.
 *
 * Data management (`layer.load`, `evict`, imports, IO restore) never comes
 * here — that is what keeps results fetched from a server from being sent back.
 *
 * A change is dispatched whole whatever its size: the resource's outbox takes
 * every operation, writes crash-recovery records in runs and hands sinks runs
 * (`createMany` / `updateMany` / `deleteMany`) where they take them. Records
 * are passed as they are — immutable snapshots the undo closures hold anyway —
 * and turned into the wire form by the resource definition, outside this frame.
 *
 * Pure: no DOM, no globals — unit-testable in Node with a stub resource.
 */
import type {AnnotationRecord} from "./types";
import {PROPS} from "./props";

export type SyncKind = "create" | "update" | "delete";
export type SyncPhase = "do" | "undo" | "redo";
export type SyncState = Map<number, AnnotationRecord | null>;

/** The part of the pipeline's `IOResource` this module uses. */
export interface SyncResource {
    create(item: unknown, options?: Record<string, unknown>): {ok: boolean; settled?: Promise<any>};
    update(itemId: string, patch: unknown, options?: Record<string, unknown>): {ok: boolean; settled?: Promise<any>};
    delete(itemId: string, options?: Record<string, unknown>): {ok: boolean; settled?: Promise<any>};
    canCreate(item: unknown, meta?: Record<string, unknown>): {ok: boolean; reason?: string; userMessage?: string};
    canUpdate(itemId: string, patch: unknown, meta?: Record<string, unknown>): {ok: boolean; reason?: string; userMessage?: string};
    canDelete(itemId: string, meta?: Record<string, unknown>): {ok: boolean; reason?: string; userMessage?: string};
}

/** What the sync needs from a viewer layer. */
export interface SyncLayer {
    readonly viewer: any;
    /** Put one annotation back to an earlier state (null = absent) without undo, guards or re-dispatch. */
    revertSync(id: number, record: AnnotationRecord | null): void;
    /** Its create was refused and rolled back: nothing may bring it back (rollbacks, undo/redo). */
    markLost(id: number): void;
    setUid(id: number, uid: string | number | null): boolean;
}

export interface SyncHooks {
    /** Is a destination bound right now (otherwise calls are skipped entirely). */
    enabled(): boolean;
    /**
     * The wire (native, fabric-shaped) form of a record. Used for the
     * `meta.object` / `meta.previous` a destination gets with each operation,
     * as the fabric engine gave them.
     */
    native?(layer: SyncLayer, record: AnnotationRecord): Record<string, unknown>;
    /** A destination assigned an id. */
    persisted(layer: SyncLayer, id: number, uid: string | number, result: unknown): void;
    log(level: "warn" | "error", ...args: unknown[]): void;
}

const kindOf = (before: AnnotationRecord | null, after: AnnotationRecord | null): SyncKind | null =>
    !before && !after ? null : !before ? "create" : !after ? "delete" : "update";

/**
 * Up to this many operations in one change carry `meta.object` / `meta.previous`
 * (the native form of the record after / before). Encoding is per record, so a
 * bulk edit of a whole slide does without them; a destination then falls back
 * to its own id map, as it does for a fabric-era replay without them.
 */
const META_OBJECT_LIMIT = 5_000;

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * What an update changes, in the native field names a destination reads (the
 * fabric engine's wire contract): only the changed fields plus `incrementId`.
 * `null` when the change is not visible on the wire (stacking order, groups),
 * or the whole record when the geometry changed — a destination storing
 * shapes has to replace it then.
 */
export function updatePatch(id: number, before: AnnotationRecord, after: AnnotationRecord):
    Record<string, unknown> | "whole" | null {
    if (before.type !== after.type || !same(before.rings, after.rings) || !same(before.params, after.params)) return "whole";
    const p: Record<string, unknown> = {};
    if (before.presetId !== after.presetId) p.presetID = after.presetId;
    if (before.layerId !== after.layerId) p.layerID = after.layerId ?? null;
    if (!same(before.uid, after.uid)) p.id = after.uid ?? null;
    for (const k of ["meta", "comments", "label", "author", "created", "sessionID"] as const) {
        if (!same(before[k], after[k])) p[k] = after[k] ?? null;
    }
    for (const k of ["private", "locked", "readOnly", "roi"] as const) {
        if (!!before[k] !== !!after[k]) p[k] = !!after[k];
    }
    const names = new Set([...Object.keys(before.props || {}), ...Object.keys(after.props || {})]);
    for (const k of names) {
        if (PROPS.isTransient(k)) continue;
        if (!same(before.props?.[k], after.props?.[k])) p[k] = after.props?.[k] ?? null;
    }
    if (!Object.keys(p).length) return null;
    p.incrementId = id;
    return p;
}

export class AnnotationSync {
    constructor(private resource: SyncResource | null, private hooks: SyncHooks) {}

    get active(): boolean {
        return !!this.resource && this.hooks.enabled();
    }

    private _meta(layer: SyncLayer, kind: SyncKind, id: number, extra: Record<string, unknown> = {}) {
        return {kind, localId: id, viewerId: layer.viewer?.uniqueId, ...extra};
    }

    /** The record itself: its `id` is the identity the outbox coalesces by (see `identityOf`). */
    private _item(_layer: SyncLayer, id: number, record: AnnotationRecord): AnnotationRecord {
        return record.id === id ? record : {...record, id};
    }

    /**
     * Would the pipeline's guards let this change through. Synchronous, no
     * destination is contacted. `source` lets a guard tell the user's gesture
     * from a programmatic change.
     */
    probe(layer: SyncLayer, id: number, before: AnnotationRecord | null, after: AnnotationRecord | null,
          source: string): {ok: boolean; reason?: string} {
        const res = this.resource;
        const kind = kindOf(before, after);
        if (!res || !kind || !this.hooks.enabled()) return {ok: true};
        const meta = this._meta(layer, kind, id, {source, previous: before ?? undefined});
        let r;
        try {
            r = kind === "create" ? res.canCreate(this._item(layer, id, after!), meta)
                : kind === "update" ? res.canUpdate(String(id), this._item(layer, id, after!), meta)
                    : res.canDelete(String(id), meta);
        } catch (e) {
            // A guard that throws must not let through what it was written to stop.
            this.hooks.log("error", "[annotations-gl] IO guard threw; the change is refused:", e);
            return {ok: false};
        }
        return r?.ok === false ? {ok: false, reason: r.userMessage || r.reason} : {ok: true};
    }

    /**
     * Dispatch a committed change: `from` is the state before, `to` the state
     * now, per annotation id. `phase` marks undo/redo replays, whose payloads
     * were validated when the change was first made.
     */
    mirror(layer: SyncLayer, from: SyncState, to: SyncState, phase: SyncPhase = "do") {
        const res = this.resource;
        if (!res || !to.size || !this.hooks.enabled()) return;
        const replay = phase === "undo" ? {fromUndo: true} : phase === "redo" ? {fromRedo: true} : {};
        const rich = !!this.hooks.native && to.size <= META_OBJECT_LIMIT;
        for (const [id, after] of to) {
            const before = from.get(id) ?? null;
            const kind = kindOf(before, after);
            if (!kind) continue;
            let patch: Record<string, unknown> | "whole" | null = "whole";
            if (kind === "update") {
                patch = updatePatch(id, before!, after!);
                if (patch === null) continue;
            }
            const extra: Record<string, unknown> = {...replay};
            if (rich) {
                // What the fabric engine handed destinations: the object (as it is
                // after the change; for a delete, the one deleted), the state it
                // replaced, and the class it had.
                try {
                    if (after) extra.object = this.hooks.native!(layer, {...after, id});
                    if (before) extra.previous = this.hooks.native!(layer, {...before, id});
                    if (!after && extra.previous) extra.object = extra.previous;
                } catch (e) {
                    this.hooks.log("warn", "[annotations-gl] native form for dispatch meta failed:", e);
                }
            }
            if (kind === "update" && before!.presetId !== after!.presetId) extra.oldPresetID = before!.presetId;
            const options = {
                // Already applied locally and already judged by `probe`.
                skipHistory: true,
                skipGuards: true,
                // A refused create removes the annotation for good: the destination
                // never had it, so the updates queued behind it are dropped unsent
                // and no rollback, undo or redo may resurrect it.
                inverseApply: kind === "create"
                    ? () => { layer.revertSync(id, null); layer.markLost(id); }
                    : () => layer.revertSync(id, before),
                inversePayload: before ? () => this._item(layer, id, before) : undefined,
                meta: this._meta(layer, kind, id, extra),
            };
            try {
                if (kind === "create") {
                    const result = res.create(this._item(layer, id, after!), options);
                    this._settle(layer, id, result);
                } else if (kind === "update") {
                    res.update(String(id), patch === "whole" ? this._item(layer, id, after!) : patch, options);
                } else {
                    res.delete(String(id), options);
                }
            } catch (e) {
                this.hooks.log("error", `[annotations-gl] dispatch of ${kind} #${id} failed:`, e);
            }
        }
    }

    /** The destination's id of a created annotation becomes its `uid`. */
    private _settle(layer: SyncLayer, id: number, result: {settled?: Promise<any>} | undefined) {
        if (!result?.settled) return;
        result.settled.then(r => {
            // A refusal was surfaced and rolled back; a coalesced op reports another op's id.
            const payload = r?.ok && r.payload && typeof r.payload === "object" ? r.payload : undefined;
            if (!payload || payload.coalesced) return;
            const uid = payload.id;
            if (typeof uid !== "string" && !(typeof uid === "number" && Number.isFinite(uid))) return;
            if (layer.setUid(id, uid)) this.hooks.persisted(layer, id, uid, r);
        }).catch(e => this.hooks.log("warn", "[annotations-gl] sync settle failed:", e));
    }
}
