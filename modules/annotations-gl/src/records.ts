/**
 * AnnotationRecord ↔ column store.
 *
 * Records are the only shape that leaves the module (API, history, IO). Every
 * record entering the store goes through {@link normalizeRecord}, which treats it
 * as untrusted: numbers must be finite, shapes must be valid, unknown fields are
 * dropped.
 */
import type {AnnotationStore, SlotExtra, StoreGeometry} from "./store";
import {Z_MAX_PLANE} from "./store";
import type {GroupRegistry, LayerRegistry, PresetRegistry} from "./presets";
import {sanitizeMeta} from "./presets";
import {KINDS, normalizeKind, paramsOfKind, sanitizeForeign} from "./kinds";
import {PROPS, carryOf} from "./props";
import type {AnnotationComment, AnnotationRecord, CommentAuthor, ShapeCode, TextParams} from "./types";
import {Flag, Shape} from "./types";

const fin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const MAX_TEXT = 4096;
const MAX_COMMENTS = 1000;

function sanitizeAuthor(v: unknown): CommentAuthor | undefined {
    if (!v || typeof v !== "object") return undefined;
    const a: CommentAuthor = {};
    const id = (v as any).id, name = (v as any).name;
    if (typeof id === "string") a.id = id.slice(0, 256);
    else if (fin(id)) a.id = id;
    if (typeof name === "string") a.name = name.slice(0, 256);
    return a.id !== undefined || a.name !== undefined ? a : undefined;
}

export function sanitizeComments(v: unknown): AnnotationComment[] | undefined {
    if (!Array.isArray(v)) return undefined;
    const out: AnnotationComment[] = [];
    for (const c of v.slice(0, MAX_COMMENTS)) {
        if (!c || typeof c !== "object") continue;
        const content = (c as any).content;
        if (typeof content !== "string") continue;
        const id = (c as any).id;
        const item: AnnotationComment = {
            id: typeof id === "string" ? id.slice(0, 256) : fin(id) ? String(id) : `c_${out.length}_${Date.now().toString(36)}`,
            content: content.slice(0, MAX_TEXT),
        };
        const author = sanitizeAuthor((c as any).author);
        if (author) item.author = author;
        const at = (c as any).createdAt;
        if (typeof at === "string" || fin(at)) item.createdAt = typeof at === "string" ? at.slice(0, 64) : at;
        if (typeof (c as any).replyTo === "string") item.replyTo = (c as any).replyTo.slice(0, 256);
        if ((c as any).removed === true) item.removed = true;
        out.push(item);
    }
    return out.length ? out : undefined;
}

/** Validated geometry for a record, or null. */
export function geometryOf(rec: AnnotationRecord): StoreGeometry | null {
    const kind = KINDS.get(rec.type);
    if (!kind) return null;
    if (kind.base === "text" && typeof (rec.params as any)?.text === "string" && (rec.params as any).text.length > MAX_TEXT) {
        rec = {...rec, params: {...(rec.params as any), text: (rec.params as any).text.slice(0, MAX_TEXT)}};
    }
    const g = normalizeKind(kind, rec);
    return g ? {type: rec.type, rings: g.rings, params: g.params} : null;
}

/**
 * Untrusted input → record (or null). Only known fields survive.
 */
export function normalizeRecord(raw: unknown): AnnotationRecord | null {
    if (!raw || typeof raw !== "object") return null;
    const r = raw as any;
    const type = r.type as ShapeCode;
    if (!fin(type) || !KINDS.get(type)) return null;
    const rec: AnnotationRecord = {
        type,
        presetId: typeof r.presetId === "string" ? r.presetId.slice(0, 256) : "",
        rings: Array.isArray(r.rings) ? r.rings : [],
    };
    if (fin(r.id) && r.id > 0) rec.id = r.id;
    if (typeof r.uid === "string") rec.uid = r.uid.slice(0, 256);
    else if (fin(r.uid)) rec.uid = r.uid;
    if ((typeof r.layerId === "string" && r.layerId.length) || fin(r.layerId)) rec.layerId = String(r.layerId).slice(0, 256);
    if (r.params && typeof r.params === "object") rec.params = {...r.params};
    if (r.private === true) rec.private = true;
    if (r.locked === true) rec.locked = true;
    if (r.readOnly === true) rec.readOnly = true;
    if (r.roi === true) rec.roi = true;
    const author = sanitizeAuthor(r.author);
    if (author) rec.author = author;
    if (fin(r.created)) rec.created = r.created;
    const comments = sanitizeComments(r.comments);
    if (comments) rec.comments = comments;
    const meta = sanitizeMeta(r.meta);
    if (meta) rec.meta = meta;
    if (typeof r.label === "string") rec.label = r.label.slice(0, 1024);
    else if (fin(r.label)) rec.label = r.label;
    if (typeof r.sessionID === "string") rec.sessionID = r.sessionID.slice(0, 256);
    else if (fin(r.sessionID)) rec.sessionID = r.sessionID;
    const foreign = sanitizeForeign(r.foreign);
    if (foreign) rec.foreign = foreign;
    const props = PROPS.sanitize(r.props);
    if (props) rec.props = props;
    const carry = carryOf(r.carry, name => PROPS.has(name));
    if (carry) rec.carry = carry;
    if (typeof r.group === "string" && r.group.length && r.group.length <= 128) rec.group = r.group;
    if (fin(r.order)) rec.order = r.order;
    const z = zRangeOf(r.zRange);
    if (z) rec.zRange = z;
    return rec;
}

/** A valid `[first, last]` plane range, or undefined (= every plane). */
export function zRangeOf(v: unknown): [number, number] | undefined {
    if (!Array.isArray(v) || v.length !== 2) return undefined;
    const a = v[0], b = v[1];
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b < a || b > Z_MAX_PLANE) return undefined;
    return [a, b];
}

/** QuPath's `ImagePlane` (`{c, z, t}`) as a single-plane range, or undefined. */
export function zRangeOfPlane(plane: unknown): [number, number] | undefined {
    const z = (plane as any)?.z;
    return Number.isInteger(z) && z >= 0 ? zRangeOf([z, z]) : undefined;
}

export function extraOf(rec: AnnotationRecord): SlotExtra {
    const e: SlotExtra = {};
    if (rec.uid !== undefined) e.uid = rec.uid;
    if (rec.author) e.author = rec.author;
    if (rec.created !== undefined) e.created = rec.created;
    if (rec.comments?.length) e.comments = rec.comments;
    if (rec.meta && Object.keys(rec.meta).length) e.meta = rec.meta;
    if (rec.label !== undefined) e.label = rec.label;
    if (rec.sessionID !== undefined) e.sessionID = rec.sessionID;
    if (rec.foreign) e.foreign = rec.foreign;
    if (rec.props && Object.keys(rec.props).length) e.props = rec.props;
    if (rec.carry && Object.keys(rec.carry).length) e.carry = rec.carry;
    if (rec.roi) e.roi = true;
    if (rec.type === Shape.TEXT && rec.params) e.text = String((rec.params as TextParams).text ?? "");
    return e;
}

export function flagsOf(rec: AnnotationRecord): number {
    return (rec.private ? Flag.PRIVATE : 0) | (rec.locked ? Flag.LOCKED : 0) | (rec.readOnly ? Flag.READ_ONLY : 0);
}

/** Insert a normalized record. Returns the slot, or -1 when the geometry is invalid. */
export function insertRecord(store: AnnotationStore, presets: PresetRegistry, layers: LayerRegistry,
                             rec: AnnotationRecord, colorHint?: unknown, groups?: GroupRegistry): number {
    const g = geometryOf(rec);
    if (!g) return -1;
    const pi = presets.indexFor(rec.presetId || undefined, colorHint);
    const li = layers.indexFor(rec.layerId);
    const slot = store.add(g, pi, li, flagsOf(rec), extraOf(rec), rec.id, groups ? groups.indexFor(rec.group) : 0);
    if (rec.order !== undefined) store.setOrder(slot, rec.order);
    if (rec.zRange) store.setZ(slot, rec.zRange);
    return slot;
}

export function paramsRecord(store: AnnotationStore, slot: number): AnnotationRecord["params"] {
    const kind = KINDS.get(store.type[slot]);
    if (!kind) return undefined;
    const params: any = paramsOfKind(kind, store.paramsOf(slot));
    if (params && kind.base === "text") params.text = store.extra(slot)?.text ?? "";
    return params;
}

export function recordOf(store: AnnotationStore, presets: PresetRegistry, layers: LayerRegistry, slot: number,
                         groups?: GroupRegistry): AnnotationRecord | null {
    if (!store.isLive(slot)) return null;
    const ex = store.extra(slot) || {};
    const f = store.flags[slot];
    const rec: AnnotationRecord = {
        id: store.idOf(slot),
        type: store.type[slot] as ShapeCode,
        presetId: presets.byIndex(store.preset[slot])?.presetID ?? "",
        layerId: layers.byIndex(store.layer[slot])?.id,
        rings: store.rings(slot),
    };
    const params = paramsRecord(store, slot);
    if (params) rec.params = params;
    const group = groups?.nameOf(store.group[slot]);
    if (group) rec.group = group;
    if (f & Flag.PRIVATE) rec.private = true;
    if (f & Flag.LOCKED) rec.locked = true;
    if (f & Flag.READ_ONLY) rec.readOnly = true;
    if (ex.roi) rec.roi = true;
    if (ex.uid !== undefined) rec.uid = ex.uid;
    if (ex.author) rec.author = {...ex.author};
    if (ex.created !== undefined) rec.created = ex.created;
    if (ex.comments) rec.comments = ex.comments.map(c => ({...c, author: c.author ? {...c.author} : undefined}));
    if (ex.meta) rec.meta = JSON.parse(JSON.stringify(ex.meta));
    if (ex.label !== undefined) rec.label = ex.label;
    if (ex.sessionID !== undefined) rec.sessionID = ex.sessionID;
    if (ex.props) rec.props = JSON.parse(JSON.stringify(ex.props));
    if (ex.carry) {
        // An owner that registered after the data was loaded reads its property now.
        const carry: Record<string, unknown> = JSON.parse(JSON.stringify(ex.carry));
        for (const name of Object.keys(carry)) {
            if (!PROPS.has(name)) continue;
            const promoted = PROPS.sanitize({[name]: carry[name]});
            if (promoted) rec.props = {...(rec.props || {}), ...promoted};
            delete carry[name];
        }
        if (Object.keys(carry).length) rec.carry = carry;
    }
    if (ex.foreign) rec.foreign = {kind: ex.foreign.kind, params: ex.foreign.params ? {...ex.foreign.params} : undefined};
    const order = store.explicitOrder(slot);
    if (order !== undefined) rec.order = order;
    const z = store.zRange(slot);
    if (z) rec.zRange = z;
    return rec;
}

/** Geometry-only replacement (used by edits and history). */
export function applyGeometry(store: AnnotationStore, slot: number, rec: AnnotationRecord): boolean {
    const g = geometryOf(rec);
    if (!g) return false;
    store.setGeometry(slot, g);
    if (rec.type === Shape.TEXT && rec.params) store.patchExtra(slot, {text: (rec.params as TextParams).text});
    return true;
}
