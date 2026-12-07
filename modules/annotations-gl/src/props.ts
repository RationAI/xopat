/**
 * Custom annotation properties.
 *
 * A record that enters the module is untrusted, so unknown fields are dropped
 * (`normalizeRecord`). An extension that needs its own data on annotations — an
 * id of a remote job, a "created at magnification" stamp — declares the
 * property names here; declared properties then survive validation, history
 * and export.
 *
 * Undeclared keys of a NATIVE object are not dropped: they are kept as `carry`
 * (see {@link carryOf}) — opaque, bounded (64 keys, 16 kB), plain JSON — so a
 * re-save does not lose another owner's data, and they become `props` when an
 * owner registers the name. So a file CAN put arbitrary (name-checked, non-
 * reserved) keys on a record: never treat `carry`, nor a `props` value promoted
 * from it, as validated beyond "plain JSON within the bounds". Other formats
 * keep only declared properties; with them, declare before the data arrives.
 *
 * Pure: no DOM, no globals — unit-testable in Node.
 */

export type PropType = "string" | "number" | "boolean" | "json" | ((value: unknown) => boolean);
export type PropValue = string | number | boolean | null | PropValue[] | {[key: string]: PropValue};

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MAX_STRING = 4096;
const MAX_JSON = 16384;

/**
 * Names the formats already use on a serialized annotation. A custom property
 * with one of these names would be read back as something else.
 */
const RESERVED = new Set([
    "id", "uid", "type", "factoryID", "presetID", "presetId", "layerID", "layerId", "layer", "color", "meta", "comments",
    "author", "created", "label", "private", "locked", "readOnly", "sessionID", "rings", "params", "props", "foreign",
    "left", "top", "width", "height", "points", "path", "objects", "angle", "scaleX", "scaleY", "originX", "originY",
    "rx", "ry", "radius", "x1", "y1", "x2", "y2", "text", "fontSize", "stroke", "strokeWidth", "fill", "opacity",
    "visible", "selectable", "evented", "xopatParams", "glBase", "glRings", "glParams", "classification", "isLocked",
    "zRange", "roi",
    "constructor", "prototype", "__proto__",
]);

function plain(value: unknown, budget: {left: number}, depth = 0): PropValue | undefined {
    if (value === null) return null;
    switch (typeof value) {
        case "string":
            budget.left -= value.length + 2;
            return budget.left >= 0 ? value : undefined;
        case "number":
            budget.left -= 8;
            return Number.isFinite(value) && budget.left >= 0 ? value : undefined;
        case "boolean":
            budget.left -= 4;
            return budget.left >= 0 ? value : undefined;
        case "object": {
            if (depth >= 6) return undefined;
            if (Array.isArray(value)) {
                const out: PropValue[] = [];
                for (const v of value) {
                    const p = plain(v, budget, depth + 1);
                    if (p === undefined) return undefined;
                    out.push(p);
                }
                return out;
            }
            const proto = Object.getPrototypeOf(value);
            if (proto !== Object.prototype && proto !== null) return undefined;
            const out: {[key: string]: PropValue} = {};
            for (const [k, v] of Object.entries(value as object)) {
                if (k === "__proto__" || k === "constructor" || k === "prototype") return undefined;
                budget.left -= k.length + 2;
                const p = plain(v, budget, depth + 1);
                if (p === undefined) return undefined;
                out[k] = p;
            }
            return out;
        }
    }
    return undefined;
}

/**
 * Rendering state fabric serializes on every object. It describes how fabric
 * drew the shape, not the annotation, and is regenerated on write — never carried.
 */
const FABRIC_RENDER = new Set([
    "version", "zoomAtCreation", "originalStrokeWidth", "isLeftClick", "hasRotatingPoint", "borderColor",
    "cornerColor", "borderScaleFactor", "hasControls", "hasBorders", "padding", "lockMovementX", "lockMovementY",
    "skewX", "skewY", "flipX", "flipY", "strokeDashArray", "strokeDashOffset", "strokeLineCap", "strokeLineJoin",
    "strokeUniform", "strokeMiterLimit", "shadow", "backgroundColor", "fillRule", "paintFirst",
    "globalCompositeOperation", "pathOffset", "fontFamily", "fontWeight", "fontStyle", "lineHeight", "underline",
    "overline", "linethrough", "textAlign", "textBackgroundColor", "charSpacing", "styles", "direction",
    "minWidth", "splitByGrapheme", "clipPath", "cornerSize", "transparentCorners", "dirty", "measure",
]);
const MAX_CARRY_KEYS = 64;

/**
 * Fields of a stored native object that nothing on this page reads: custom
 * properties of an owner that has not registered yet (a plugin loaded later,
 * or not at all in this deployment). They are kept as opaque data — bounded,
 * plain JSON only, never interpreted — so loading and saving again does not
 * lose them, and become `props` once their owner registers the name.
 */
export function carryOf(raw: unknown, known: (name: string) => boolean): Record<string, PropValue> | undefined {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    let out: Record<string, PropValue> | undefined;
    let count = 0;
    const budget = {left: MAX_JSON};
    for (const [name, value] of Object.entries(raw as object)) {
        if (!NAME_RE.test(name) || RESERVED.has(name) || FABRIC_RENDER.has(name) || known(name)) continue;
        if (value === undefined) continue;
        if (++count > MAX_CARRY_KEYS) break;
        const v = plain(value, budget);
        if (v === undefined) { if (budget.left < 0) break; continue; }
        (out ??= {})[name] = v;
    }
    return out;
}

function accept(type: PropType, value: unknown): PropValue | undefined {
    if (type === "string") return typeof value === "string" && value.length <= MAX_STRING ? value : undefined;
    if (type === "number") return typeof value === "number" && Number.isFinite(value) ? value : undefined;
    if (type === "boolean") return typeof value === "boolean" ? value : undefined;
    const copy = plain(value, {left: MAX_JSON});
    if (copy === undefined) return undefined;
    if (typeof type === "function") {
        try {
            return type(copy) === true ? copy : undefined;
        } catch {
            return undefined;
        }
    }
    return copy;
}

export class PropsRegistry {
    /** name → declaring owner + type */
    private readonly _props = new Map<string, {owner: string; type: PropType; transient: boolean}>();

    /**
     * Declare properties. `schema` maps a property name to its type: `"string"`,
     * `"number"`, `"boolean"`, `"json"` (plain JSON up to 16 kB), or a predicate
     * over a JSON value. Returns the function that withdraws the declaration.
     */
    register(ownerId: string, schema: Record<string, PropType>, options: {transient?: boolean} = {}): () => void {
        if (typeof ownerId !== "string" || !ownerId) throw new Error("annotations-gl: registerProps needs an owner id");
        const names: string[] = [];
        for (const [name, type] of Object.entries(schema || {})) {
            if (!NAME_RE.test(name) || RESERVED.has(name)) throw new Error(`annotations-gl: '${name}' cannot be a custom property name`);
            if (typeof type !== "function" && !["string", "number", "boolean", "json"].includes(type as string)) {
                throw new Error(`annotations-gl: property '${name}' has an unknown type`);
            }
            const taken = this._props.get(name);
            if (taken && taken.owner !== ownerId) {
                throw new Error(`annotations-gl: property '${name}' is already declared by '${taken.owner}'`);
            }
            names.push(name);
        }
        const transient = options?.transient === true;
        for (const name of names) this._props.set(name, {owner: ownerId, type: schema[name], transient});
        return () => {
            for (const name of names) if (this._props.get(name)?.owner === ownerId) this._props.delete(name);
        };
    }

    get size(): number {
        return this._props.size;
    }

    names(): string[] {
        return Array.from(this._props.keys());
    }

    has(name: string): boolean {
        return this._props.has(name);
    }

    /**
     * A transient property lives on the annotation in this page only: readable
     * like any other (records, scripting, labels), never written out — not to a
     * file, a bundle, or a persistence destination. For data an integration
     * re-derives on load (values a server computed for the annotation).
     */
    isTransient(name: string): boolean {
        return this._props.get(name)?.transient === true;
    }

    /** The properties of a record that leave the page (transient ones removed), or undefined when none. */
    persisted(props: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
        if (!props) return undefined;
        let out: Record<string, unknown> | undefined;
        for (const [k, v] of Object.entries(props)) {
            if (this.isTransient(k)) continue;
            (out ??= {})[k] = v;
        }
        return out;
    }

    /** Declared, valid properties of an untrusted bag — or undefined when none survive. */
    sanitize(raw: unknown): Record<string, PropValue> | undefined {
        if (!this._props.size || !raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
        let out: Record<string, PropValue> | undefined;
        for (const [name, {type}] of this._props) {
            if (!Object.prototype.hasOwnProperty.call(raw, name)) continue;
            const v = accept(type, (raw as any)[name]);
            if (v === undefined) continue;
            (out ??= {})[name] = v;
        }
        return out;
    }
}

/** One registry per page, like kinds: records are validated by pure functions. */
export const PROPS = new PropsRegistry();
