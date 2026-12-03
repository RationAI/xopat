/**
 * Named per-annotation styles.
 *
 * A style overrides how individual annotations are drawn — colour, fill and
 * stroke opacity, stroke width, a dash pattern that may march — without touching
 * their class (preset) or the module-wide display settings. Styles are defined
 * once on the module and *assigned* to annotations per viewer layer
 * (`layer.setStyle(ids, styleId)`).
 *
 * On the GPU a style is one column of a 256-wide table texture and an
 * assignment is one byte per annotation, so restyling a million annotations is
 * a texel upload, never a re-tessellation. That is also why this is a push
 * model: a callback asked per annotation would cost a JS call per feature on
 * every invalidation.
 *
 * Assignments are transient — not exported, not part of undo. They express the
 * state of something outside the annotation (a job running on it, a failed
 * upload), which the owner re-derives after a reload.
 *
 * Pure: no DOM, no globals — unit-testable in Node.
 */
import {colorBytes, normalizeColor} from "./presets";

export interface StyleSpec {
    /** CSS colour replacing the class colour. */
    color?: string;
    /** 0..1, replaces the global fill opacity. 0 = outline only. */
    fillOpacity?: number;
    /** 0..1, replaces the global stroke opacity. */
    strokeOpacity?: number;
    /** Multiplier of the global stroke width (0.25..8). */
    strokeScale?: number;
    /** Dash pattern `[on, off]` in CSS pixels. */
    dash?: [number, number];
    /** Dash movement along the outline, CSS pixels per second (negative = backwards). */
    dashSpeed?: number;
}

export interface Style {
    readonly id: string;
    /** 1..255; 0 means "no style". */
    readonly index: number;
    readonly color: string | null;
    readonly fillOpacity: number | null;
    readonly strokeOpacity: number | null;
    readonly strokeScale: number;
    readonly dash: [number, number] | null;
    readonly dashSpeed: number;
}

export type StyleEvent = "defined" | "updated" | "removed";

/** Texels per style: 3 RGBA rows. */
export const STYLE_ROWS = 3;
export const STYLE_COLUMNS = 256;

const num = (v: unknown, lo: number, hi: number): number | null =>
    typeof v === "number" && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : null;

function normalize(id: string, index: number, spec: StyleSpec | undefined): Style {
    const s: any = spec && typeof spec === "object" ? spec : {};
    let dash: [number, number] | null = null;
    if (Array.isArray(s.dash)) {
        const on = num(s.dash[0], 0.5, 512), off = num(s.dash[1], 0.5, 512);
        if (on !== null && off !== null) dash = [on, off];
    }
    return Object.freeze({
        id, index,
        color: s.color === undefined ? null : normalizeColor(s.color),
        fillOpacity: num(s.fillOpacity, 0, 1),
        strokeOpacity: num(s.strokeOpacity, 0, 1),
        strokeScale: num(s.strokeScale, 0.25, 8) ?? 1,
        dash,
        dashSpeed: dash ? (num(s.dashSpeed, -2000, 2000) ?? 0) : 0,
    });
}

export class StyleRegistry {
    /** Bumped on every change; the renderer re-uploads the table against it. */
    revision = 0;
    private readonly _byId = new Map<string, Style>();
    private readonly _byIndex: (Style | undefined)[] = [];
    private readonly _listeners = new Set<(ev: StyleEvent, style: Style) => void>();

    /**
     * Define a style. Returns the function that removes it (annotations carrying
     * it fall back to their class look).
     */
    define(id: string, spec: StyleSpec): () => void {
        if (typeof id !== "string" || !id.length || id.length > 128) throw new Error("annotations-gl: a style needs a string id");
        if (this._byId.has(id)) throw new Error(`annotations-gl: style '${id}' is already defined`);
        let index = 0;
        for (let i = 1; i < STYLE_COLUMNS; i++) if (!this._byIndex[i]) { index = i; break; }
        if (!index) throw new Error(`annotations-gl: at most ${STYLE_COLUMNS - 1} styles can be defined`);
        const style = normalize(id, index, spec);
        this._byId.set(id, style);
        this._byIndex[index] = style;
        this._emit("defined", style);
        return () => {
            if (this._byId.get(id)?.index !== index) return;
            const cur = this._byId.get(id)!;
            this._byId.delete(id);
            this._byIndex[index] = undefined;
            this._emit("removed", cur);
        };
    }

    /** Replace the look of a defined style; every annotation carrying it follows. */
    update(id: string, spec: StyleSpec): boolean {
        const prev = this._byId.get(id);
        if (!prev) return false;
        const style = normalize(id, prev.index, spec);
        this._byId.set(id, style);
        this._byIndex[prev.index] = style;
        this._emit("updated", style);
        return true;
    }

    get(id: string): Style | undefined {
        return this._byId.get(id);
    }

    byIndex(index: number): Style | undefined {
        return this._byIndex[index];
    }

    /** Table index of a style id; 0 when it is not defined. */
    indexOf(id: string): number {
        return this._byId.get(id)?.index ?? 0;
    }

    list(): Style[] {
        return Array.from(this._byId.values());
    }

    /** Some style gives a fill / a stroke although the global setting may be 0. */
    get forcesFill(): boolean {
        for (const s of this._byId.values()) if ((s.fillOpacity ?? 0) > 0) return true;
        return false;
    }

    get forcesStroke(): boolean {
        for (const s of this._byId.values()) if ((s.strokeOpacity ?? 0) > 0) return true;
        return false;
    }

    /**
     * The GPU table, `STYLE_COLUMNS × STYLE_ROWS` RGBA float texels, row-major:
     * row 0 `r, g, b, hasColor`; row 1 `fillOpacity (-1 = inherit),
     * strokeOpacity (-1 = inherit), strokeScale, dashOn (0 = none)`;
     * row 2 `dashOff, dashSpeed, 0, 0`. Column 0 is "no style".
     */
    table(): Float32Array {
        const t = new Float32Array(STYLE_COLUMNS * STYLE_ROWS * 4);
        for (let i = 0; i < STYLE_COLUMNS; i++) {
            const s = this._byIndex[i];
            const r0 = i * 4, r1 = (STYLE_COLUMNS + i) * 4, r2 = (STYLE_COLUMNS * 2 + i) * 4;
            t[r1] = -1; t[r1 + 1] = -1; t[r1 + 2] = 1;
            if (!s) continue;
            if (s.color) {
                const [r, g, b] = colorBytes(s.color);
                t[r0] = r / 255; t[r0 + 1] = g / 255; t[r0 + 2] = b / 255; t[r0 + 3] = 1;
            }
            if (s.fillOpacity !== null) t[r1] = s.fillOpacity;
            if (s.strokeOpacity !== null) t[r1 + 1] = s.strokeOpacity;
            t[r1 + 2] = s.strokeScale;
            if (s.dash) {
                t[r1 + 3] = s.dash[0];
                t[r2] = s.dash[1];
                t[r2 + 1] = s.dashSpeed;
            }
        }
        return t;
    }

    on(fn: (ev: StyleEvent, style: Style) => void): () => void {
        this._listeners.add(fn);
        return () => this._listeners.delete(fn);
    }

    private _emit(ev: StyleEvent, style: Style) {
        this.revision++;
        for (const fn of Array.from(this._listeners)) fn(ev, style);
    }
}
