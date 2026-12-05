/**
 * Fixed-area tool: annotations of a set size, for regions of interest and
 * fields of view to count in.
 *
 * Two ways of setting the size:
 *  - `area` (what the module registers): press and drag; as the drag grows, the area snaps to the
 *    1-2-5 sequence (1, 2, 5, 10, 20, 50, …) in calibrated units — µm² with a
 *    scalebar, image px² without — and a label at the cursor shows it.
 *  - `box`: one click drops a rectangle of a set width and height, centred on
 *    the pointer.
 *
 * This is the reference extension. It is written against the same surface a
 * plugin gets — `ToolHost`, a `ToolDescriptor`, the `controls()` hook — and is
 * registered through `module.registerTool` like any tool from outside.
 */
import {CreateTool} from "../tools";
import type {Pt, ToolHost} from "../tools";
import type {ToolDescriptor} from "../tool-registry";
import type {ScreenView} from "../overlay";
import {toScreen} from "../overlay";
import type {AnnotationRecord} from "../types";
import {Shape} from "../types";
import {ellipseRing} from "../geometry";
import {snap125} from "../tools/raster";

export interface FixedAreaOptions {
    /** Box size in image pixels (`box` mode). */
    width: number;
    height: number;
    /** How the size is set. Default `box`. */
    mode?: "area" | "box";
    /** What an `area` drag draws. Default `rect` (a square). */
    shape?: "rect" | "ellipse";
    /** What it draws is a region of interest (see `roi.ts`). Default true: fixed areas are what counts are made in. */
    roi?: boolean;
}

const MIN = 1, MAX = 1_000_000;
const clampSize = (v: unknown, d: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.max(MIN, Math.min(MAX, Math.round(v))) : d;

/**
 * Area (image px²) a drag of `dx`, `dy` image pixels stands for: the drag
 * distance is the would-be side length, snapped to 1-2-5 in µm² when the slide
 * is calibrated (`pixelsPerMeter`), in px² otherwise.
 */
export function snappedArea(dx: number, dy: number, pixelsPerMeter: number | undefined): number {
    const raw = dx * dx + dy * dy;
    if (!(raw > 0)) return 0;
    const ppm = typeof pixelsPerMeter === "number" && pixelsPerMeter > 1 ? pixelsPerMeter : 0;
    if (!ppm) return snap125(raw);
    return snap125(raw / (ppm * ppm) * 1e12) / 1e12 * ppm * ppm;
}

/** The shape of a given area anchored at the press: a square growing towards the cursor, or a circle around the press. */
export function fixedAreaRecord(anchor: Pt, cursor: Pt, areaPx: number, shape: "rect" | "ellipse"): AnnotationRecord | null {
    if (!(areaPx > 0)) return null;
    if (shape === "ellipse") {
        const r = Math.sqrt(areaPx / Math.PI);
        const params = {cx: anchor.x, cy: anchor.y, rx: r, ry: r, angle: 0};
        return {type: Shape.ELLIPSE, presetId: "", rings: [ellipseRing(params)], params};
    }
    const side = Math.sqrt(areaPx);
    const x = cursor.x >= anchor.x ? anchor.x : anchor.x - side, y = cursor.y >= anchor.y ? anchor.y : anchor.y - side;
    return {type: Shape.RECT, presetId: "", rings: [[x, y, x + side, y, x + side, y + side, x, y + side]],
        params: {x, y, w: side, h: side, angle: 0}};
}

export class FixedAreaTool extends CreateTool {
    readonly id = "fixed-area";
    private _cursor: Pt | null = null;
    private _anchor: Pt | null = null;

    constructor(host: ToolHost, private options: FixedAreaOptions) {
        super(host);
    }

    private get _box(): boolean { return this.options.mode === "box"; }

    get busy(): boolean { return this._anchor !== null; }

    private _boxRecord(p: Pt): AnnotationRecord {
        const {width: w, height: h} = this.options;
        const x = p.x - w / 2, y = p.y - h / 2;
        return {type: Shape.RECT, presetId: "", rings: [[x, y, x + w, y, x + w, y + h, x, y + h]], params: {x, y, w, h, angle: 0}};
    }

    private _area(): number {
        const a = this._anchor, c = this._cursor;
        return a && c ? snappedArea(c.x - a.x, c.y - a.y, this.host.viewer?.scalebar?.pixelsPerMeter) : 0;
    }

    private _dragRecord(): AnnotationRecord | null {
        const a = this._anchor, c = this._cursor;
        return a && c ? fixedAreaRecord(a, c, this._area(), this.options.shape === "ellipse" ? "ellipse" : "rect") : null;
    }

    onPress(p: Pt): boolean {
        if (this._box) return false;
        const q = this.host.settings.snapEnabled ? (this.host.snap(p.x, p.y) ?? p) : p;
        this._anchor = {x: q.x, y: q.y};
        this._cursor = p;
        return true;
    }

    onDrag(p: Pt): void {
        if (!this._anchor) return;
        this._cursor = p;
        this.host.requestRender();
    }

    onRelease(): void {
        const rec = this._dragRecord();
        this._anchor = null;
        // A press without a real drag has no area yet: nothing is created.
        if (rec) this.host.create(rec, {roi: this.options.roi !== false});
        this.host.requestRender();
    }

    onClick(p: Pt): boolean {
        if (this._box) this.host.create(this._boxRecord(p), {roi: this.options.roi !== false});
        return true;
    }

    // A second click of a double-click already placed its box; do not let the viewer zoom.
    onDoubleClick(): boolean { return true; }

    onMove(p: Pt | null): void {
        this._cursor = p;
        if (this._box) this.host.requestRender();
    }

    onKey(key: string): boolean {
        if (key !== "Escape" || !this._anchor) return false;
        this.cancel();
        this.host.requestRender();
        return true;
    }

    draw(ctx: CanvasRenderingContext2D, v: ScreenView): void {
        if (this._box) {
            if (this._cursor) this.preview(ctx, v, this._boxRecord(this._cursor));
            return;
        }
        const rec = this._dragRecord();
        if (!rec || !this._cursor) return;
        this.preview(ctx, v, rec);
        // The snapped area, next to the cursor, in the units the rest of the application shows.
        const area = this._area();
        const scalebar = this.host.viewer?.scalebar;
        const text = typeof scalebar?.imageAreaToGivenUnits === "function" ? String(scalebar.imageAreaToGivenUnits(area)) : `${Math.round(area)} px²`;
        const [sx, sy] = toScreen(v, this._cursor.x, this._cursor.y);
        ctx.save();
        ctx.font = "11px monospace";
        const w = ctx.measureText(text).width + 12;
        ctx.fillStyle = "rgba(0,0,0,0.75)";
        ctx.fillRect(sx + 14, sy + 14, w, 18);
        ctx.fillStyle = "#fff";
        ctx.textBaseline = "middle";
        ctx.fillText(text, sx + 20, sy + 23);
        ctx.restore();
    }

    cancel(): void {
        this._anchor = null;
        this._cursor = null;
    }
}

/**
 * @param ns translation namespace of the module
 * @param options shared by every viewer: the size is a property of the tool, not of one viewport
 */
export function fixedAreaTool(ns: string, options: FixedAreaOptions = {width: 512, height: 512}): ToolDescriptor {
    options.width = clampSize(options.width, 512);
    options.height = clampSize(options.height, 512);
    options.mode = options.mode === "area" ? "area" : "box";
    options.shape = options.shape === "ellipse" ? "ellipse" : "rect";
    options.roi = options.roi !== false;
    return {
        id: "fixed-area",
        icon: "ph-ruler",
        titleKey: `${ns}:tools.fixedArea.title`,
        hintKey: `${ns}:tools.fixedArea.hint`,
        order: 45,
        create: host => new FixedAreaTool(host, options),
        controls: ({host, refresh}) => {
            const van = (globalThis as any).van;
            const {div, label, span, input, select, option} = van.tags;
            const pick = (key: "mode" | "shape", values: string[]) => label({class: "flex items-center gap-1 text-xs"},
                span({class: "w-14 opacity-70"}, host.t(`tools.fixedArea.${key}`)),
                select({class: "select select-xs select-bordered flex-1", "aria-label": host.t(`tools.fixedArea.${key}`),
                        onchange: (e: any) => { (options as any)[key] = e.target.value; host.requestRender(); refresh(); }},
                    values.map(v => option({value: v, selected: options[key] === v}, host.t(`tools.fixedArea.${key}Options.${v}`)))));
            const field = (key: "width" | "height") => label({class: "flex items-center gap-1 text-xs"},
                span({class: "w-14 opacity-70"}, host.t(`tools.fixedArea.${key}`)),
                input({
                    type: "number", class: "input input-xs input-bordered w-24", min: MIN, max: MAX, step: 1,
                    value: options[key], "aria-label": host.t(`tools.fixedArea.${key}`),
                    onchange: (e: any) => {
                        options[key] = clampSize(Number(e.target.value), options[key]);
                        host.requestRender();
                        refresh();
                    },
                }),
                span({class: "opacity-50"}, "px"));
            const roi = label({class: "flex items-center gap-1 text-xs cursor-pointer"},
                input({type: "checkbox", class: "checkbox checkbox-xs", checked: options.roi !== false,
                    onchange: (e: any) => { options.roi = !!e.target.checked; refresh(); }}),
                span(host.t("tools.fixedArea.roi")));
            return div({class: "flex flex-col gap-1"}, pick("mode", ["area", "box"]),
                ...(options.mode === "box" ? [field("width"), field("height")] : [pick("shape", ["rect", "ellipse"])]), roi);
        },
    };
}
