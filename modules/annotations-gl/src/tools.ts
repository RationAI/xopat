/**
 * Interaction modes. Input arrives as OpenSeadragon viewer gestures
 * (`canvas-press/drag/release/click/double-click`) already converted to image
 * pixels.
 *
 * Whether the slide navigates is a property of the tool, not of a gesture
 * (`Tool.navigation`): the select tool is the one mode where the viewer pans
 * and zooms, every other tool holds the slide still for as long as it is
 * active, so a stroke can never turn into a pan. Returning `true` from
 * press/click/wheel still claims that one gesture in a navigating tool.
 */
import type {AnnotationRecord, RectParams} from "./types";
import {Shape} from "./types";
import {KINDS, dragKind, handlesOfKind, isAreaCode, isVertexKind, minVerticesOf, translateKind} from "./kinds";
import type {Handle, ScreenView} from "./overlay";
import {HANDLE_PX, drawBox, drawBrush, drawHandles, drawLasso, drawRecord, toImage, toScreen} from "./overlay";
import {ellipseRing, rectFromCorners} from "./geometry";
import type {Region} from "./hit-test";
import type {ToolDescriptor} from "./tool-registry";

/**
 * What the viewer may do while a tool is active.
 * - `"on"`: pan and zoom as usual; only gestures the tool claims are withheld.
 * - `"zoom"`: no panning, no click or double-click zoom; the wheel (and a pinch) still zooms.
 * - `"off"`: the slide does not move at all.
 */
export type ToolNavigation = "on" | "zoom" | "off";

export type SelectMode = "replace" | "add" | "toggle" | "remove";

/**
 * What a tool sees of the layer it works on. Tools are the one place that
 * works in **slots** — the store's row indices, valid only until the next
 * structural change — because hit-testing and interactive edits run per
 * pointer move. Everything outside a tool speaks runtime **ids** (the layer's
 * public API); `idOf`/`slotOf` cross between the two.
 */
export interface ToolHost {
    /** Runtime id of a slot (what events, the layer API and integrations use). */
    idOf(slot: number): number;
    /** Slot of a runtime id, or -1. */
    slotOf(id: number): number;
    view(): ScreenView | null;
    /** Slots under the point, topmost first. `reach` (image px) widens the point into a disc. */
    hitAll(x: number, y: number, reach?: number): number[];
    readonly selection: ReadonlySet<number>;
    select(slots: number[], mode: SelectMode): void;
    selectInBox(x0: number, y0: number, x1: number, y1: number, additive: boolean): void;
    /** Select every annotation lying entirely within a rectangle or a lasso outline. */
    selectInRegion(region: Region, mode: "replace" | "add" | "remove"): void;
    /** Ask for another tool (in every viewer). False when it is unknown or refused. */
    requestTool(id: string): boolean;
    setHover(slot: number): void;
    isEditable(slot: number): boolean;
    recordOf(slot: number): AnnotationRecord | null;
    /** Start an interactive edit: slots are hidden on the GPU, working copies drawn here. */
    beginEdit(slots: number[]): Map<number, AnnotationRecord>;
    /** Working copies changed. */
    editChanged(): void;
    commitEdit(): void;
    cancelEdit(): void;
    readonly editing: Map<number, AnnotationRecord> | null;
    /**
     * Create a new annotation; returns its id, or -1 when it was refused. Preset
     * and layer default to the active ones. `true`/`false` is short for `{select}`.
     */
    create(rec: Pick<AnnotationRecord, "type" | "rings" | "params">, options?: boolean | CreateOptions): number;
    /** Type into a text annotation in place. False when the slot is not an editable text. */
    editText(slot: number, options?: {selectAll?: boolean}): boolean;
    /** Replace a slot's geometry (null = delete), undoable. */
    replaceGeometry(slot: number, rec: Pick<AnnotationRecord, "type" | "rings" | "params"> | null): void;
    removeSelection(): void;
    requestRender(): void;
    setCursor(cursor: string): void;
    presetColor(slot?: number): string;
    readonly settings: {strokePx: number; fillOpacity: number; brushPx: number; textPx: number; snapEnabled: boolean; snapPx: number};
    /**
     * Pixels of what the viewer shows (RGBA rows from the top-left), optionally
     * of chosen shader layers only: `{layers: {shaderIds}, transparent, width,
     * height, maxPixels}`. For tools that segment from the image. No consent
     * prompt: the pixels stay inside the tool and the user's gesture is the request.
     */
    readViewport(options?: Record<string, unknown>): Promise<{width: number; height: number; data: Uint8ClampedArray; isComplete: boolean}>;
    /** Nearest vertex of an existing annotation within `radiusPx` screen pixels (default: the snap setting), or null. */
    snap(x: number, y: number, radiusPx?: number): {x: number; y: number; id: number} | null;
    /**
     * Show transient preview annotations owned by `ownerId` (null clears): drawn
     * dashed, not exported, not hit-tested, no events. See `layer.promotePreview`.
     */
    setPreview(ownerId: string, records: unknown[] | null): number;
    /** The OpenSeadragon viewer this layer belongs to. */
    readonly viewer: any;
    /**
     * Paint (`add`) or erase (`remove`) a brush stroke. `target` is the slot of the
     * area annotation to modify, or -1 to create a new one. Sizes in image pixels.
     */
    brush(target: number, path: number[], radius: number, mode: "add" | "remove", cell: number): void;
    /**
     * The same stroke painted live: `beginBrush`, then `extendBrush` with more
     * centre points (flat image px) as the pointer moves — the annotation follows
     * on the next frame — and `endBrush` to make it one undoable change, or
     * `cancelBrush` to drop it. False when the stroke cannot start.
     */
    beginBrush(target: number, radius: number, mode: "add" | "remove", cell: number): boolean;
    extendBrush(points: number[]): void;
    endBrush(): void;
    cancelBrush(): void;
    /**
     * Add a filled shape (even-odd rings, image px) to an area annotation or cut
     * it out of one — what `brush` does with a stroke. `target` -1 with `add`
     * creates a new annotation from the shape.
     */
    combine(target: number, rings: number[][], mode: "add" | "remove", cell: number): void;
    /** A tool changed a shared setting (the brush size by the wheel): let the UI follow. */
    settingsChanged(): void;
    /** The active tool is held by its hold-to-activate key: a plain wheel adjusts it instead of zooming. */
    readonly toolHeld?: boolean;
    /** Tell the user something about this viewport (why a gesture did nothing). Pass translated text. */
    notify(text: string): void;
    /** Turn the previews of an owner into annotations (one undo step). Returns the new ids. */
    promotePreview(ownerId: string, indices?: number[]): number[];
    /** Translate a key of the annotations-gl namespace. */
    t(key: string): string;
    /** The class new annotations get; `secondary` is the one bound to the other mouse button. */
    activePresetId(button?: "primary" | "secondary"): string;
    /** The mouse button of the gesture in progress (or of the last one). */
    readonly button: "primary" | "secondary";
}

export interface CreateOptions {
    /** Select the new annotation. Default true. */
    select?: boolean;
    presetId?: string;
    layerId?: string;
    /** Custom properties (only names registered with `registerProps` survive). */
    props?: Record<string, unknown>;
    /** Create a region of interest (see `roi.ts`). */
    roi?: boolean;
}

export interface Pt { x: number; y: number; }
type Mods = {shift: boolean; ctrl: boolean; alt: boolean};

export function modsOf(e: any): Mods {
    const o = e?.originalEvent || {};
    return {shift: !!(e?.shift ?? o.shiftKey), ctrl: !!(o.ctrlKey || o.metaKey), alt: !!o.altKey};
}

/**
 * Whether a wheel adjusts the tool's setting rather than zooming: Alt or Shift
 * held, or the tool held by its key (the fabric module's behaviour).
 */
export function wheelAdjusts(host: ToolHost, e: any): boolean {
    const mods = modsOf(e);
    return mods.alt || mods.shift || host.toolHeld === true;
}

/**
 * Wheel direction, +1 up / -1 down / 0 none. The viewer's `e.scroll` reads
 * `deltaY` only, but with Shift held most platforms turn the wheel horizontal
 * (`deltaY` 0, `deltaX` set), so `e.scroll` is 0 for every Shift+wheel.
 */
export function wheelDirection(e: any): number {
    const o = e?.originalEvent;
    const d = o ? (o.deltaY || o.deltaX || 0) : 0;
    if (d) return d < 0 ? 1 : -1;
    return Math.sign(e?.scroll || 0);
}

export abstract class Tool {
    /**
     * The tool's registry id: the toolbar marks the active tool by it, and
     * `annotation-drawn` reports it as `tool`. An extension may reuse a built-in
     * tool under its own id by setting `id` on the instance its `create()`
     * returns (`empaia-app-ui`'s quick-ROI tool does) — so a built-in tool must
     * never decide what it does from `id`; it keeps that in its own fields.
     */
    abstract readonly id: string;
    /** CSS cursor over the slide while the tool is active. */
    cursor = "crosshair";
    /**
     * Whether the slide navigates while this tool is active. The default keeps
     * it still apart from zooming, which is what a drawing tool wants.
     */
    navigation: ToolNavigation = "zoom";
    /**
     * What the right mouse button does while the tool is active.
     * - `"none"`: `onSecondaryPress`/`onSecondaryRelease` only (a context menu unless claimed).
     * - `"preset"`: while a class is bound to the right button, a right-button
     *   gesture drives the tool exactly as the left one does (`onPress`,
     *   `onDrag`, `onRelease`, `onClick`) and what it creates gets that class.
     * - `"always"`: the same, whether or not a class is bound — for tools that
     *   give the right button a meaning of their own (`host.button` tells which).
     */
    secondaryGesture: "none" | "preset" | "always" = "none";
    /**
     * Where the selected annotation's toolbar pill is drawn while the tool is active.
     * - `"anchored"`: above the annotation, for tools that work on annotations.
     * - `"docked"` (default): at the top centre of the viewport. A tool that works
     *   on empty slide area needs the area next to the annotation free.
     */
    pillPlacement: "anchored" | "docked" = "docked";
    constructor(protected host: ToolHost) {}
    /** The tool is being switched to. Return false to refuse (the previous tool stays). */
    onActivate(): boolean | void {}
    /** The tool is being switched away from (after `cancel()`). */
    onDeactivate(): void {}
    onPress(_p: Pt, _e: any): boolean { return false; }
    onDrag(_p: Pt, _e: any): void {}
    onRelease(_p: Pt, _e: any): void {}
    onClick(_p: Pt, _e: any): boolean { return false; }
    onDoubleClick(_p: Pt, _e: any): boolean { return false; }
    onMove(_p: Pt | null): void {}
    /** Mouse wheel over the slide (`e.scroll` is ±1). Return true to keep the viewer from zooming. */
    onWheel(_p: Pt, _e: any): boolean { return false; }
    /** Non-primary (right/middle) button. Return true to claim it — no context menu opens then. */
    onSecondaryPress(_p: Pt, _e: any): boolean { return false; }
    onSecondaryRelease(_p: Pt, _e: any): void {}
    /**
     * Steps inside an unfinished drawing (a polygon's vertices). While
     * `canUndo()`/`canRedo()` is true, the application's undo/redo comes here
     * instead of reverting the last committed change.
     */
    canUndo(): boolean { return false; }
    undo(): boolean { return false; }
    canRedo(): boolean { return false; }
    redo(): boolean { return false; }
    /** Contextual keys only (Escape, Enter, Backspace, Delete). */
    onKey(_key: string): boolean { return false; }
    draw(_ctx: CanvasRenderingContext2D, _v: ScreenView): void {}
    cancel(): void {}
    /** Whether the gesture in progress is a drawing (blocks context menus). */
    get busy(): boolean { return false; }
    protected px(): number {
        return this.host.view()?.scale || 1;
    }
}

// ------------------------------------------------------------------ handles

export function handlesOf(rec: AnnotationRecord): Handle[] {
    const kind = KINDS.get(rec.type);
    return kind ? handlesOfKind(kind, rec) : [];
}

function pickHandle(v: ScreenView, handles: Handle[], p: Pt): Handle | null {
    const [sx, sy] = toScreen(v, p.x, p.y);
    const r = HANDLE_PX + 3;
    for (let i = handles.length - 1; i >= 0; i--) {
        const [hx, hy] = toScreen(v, handles[i].x, handles[i].y);
        if ((hx - sx) ** 2 + (hy - sy) ** 2 <= r * r) return handles[i];
    }
    return null;
}

/** Whether a vertex may be removed from a ring with `n` vertices. */
function canRemoveVertex(t: number, n: number): boolean {
    const kind = KINDS.get(t);
    return !!kind && isVertexKind(kind) && kind.insertable !== false && n > minVerticesOf(kind);
}

/** Translate a record by (dx, dy), returning a new record. */
export function translated(rec: AnnotationRecord, dx: number, dy: number): AnnotationRecord {
    return translateKind(KINDS.get(rec.type), rec, dx, dy);
}

/** Apply a handle drag to a record; returns the new record. */
export function dragHandle(rec: AnnotationRecord, h: Handle, p: Pt): AnnotationRecord {
    const kind = KINDS.get(rec.type);
    return kind ? dragKind(kind, rec, h, p) : rec;
}

// ------------------------------------------------------------------ navigate / select

/** Shared by the tools that pick annotations by clicking: selection and overlap cycling. */
export abstract class PickTool extends Tool {
    override pillPlacement: "anchored" | "docked" = "anchored";
    private _cycle: {x: number; y: number; hits: number[]} | null = null;

    /** Select what is under `p`. Returns whether anything was hit. */
    protected pick(p: Pt, mods: Mods): boolean {
        const hits = this.host.hitAll(p.x, p.y);
        this._cycle = hits.length ? {x: p.x, y: p.y, hits} : null;
        if (!hits.length) {
            if (!mods.ctrl && !mods.alt) this.host.select([], "replace");
            return false;
        }
        this.host.select([hits[0]], mods.alt ? "remove" : mods.ctrl ? "toggle" : "replace");
        return true;
    }

    onClick(p: Pt, e: any): boolean {
        return this.pick(p, modsOf(e));
    }

    onDoubleClick(p: Pt, _e?: any): boolean {
        // Cycle through overlapping annotations under the cursor.
        const c = this._cycle;
        const hits = c && Math.abs(c.x - p.x) < 1e-6 && Math.abs(c.y - p.y) < 1e-6 ? c.hits : this.host.hitAll(p.x, p.y);
        if (hits.length < 2) return hits.length > 0;
        const cur = hits.findIndex(s => this.host.selection.has(s));
        this.host.select([hits[(cur + 1) % hits.length]], "replace");
        this._cycle = {x: p.x, y: p.y, hits};
        return true;
    }
}

/**
 * The navigation mode: the slide pans and zooms, a click selects. Selecting
 * never starts an edit — that is the `edit` tool, chosen explicitly.
 */
export class SelectTool extends PickTool {
    readonly id = "select";
    cursor = "";
    navigation: ToolNavigation = "on";
    private _box: {start: Pt; now: Pt; additive: boolean} | null = null;

    get busy(): boolean { return this._box !== null; }

    onPress(p: Pt, e: any): boolean {
        const mods = modsOf(e);
        if (!mods.shift) return false;
        this._box = {start: p, now: p, additive: mods.ctrl};
        return true;
    }

    onDrag(p: Pt): void {
        if (!this._box) return;
        this._box.now = p;
        this.host.requestRender();
    }

    onRelease(): void {
        const d = this._box;
        this._box = null;
        if (!d) return;
        this.host.selectInBox(d.start.x, d.start.y, d.now.x, d.now.y, d.additive);
        this.host.requestRender();
    }

    onMove(p: Pt | null): void {
        if (this._box) return;
        const top = p ? this.host.hitAll(p.x, p.y)[0] : undefined;
        this.host.setHover(top ?? -1);
        this.host.setCursor(top === undefined ? "" : "pointer");
    }

    onKey(key: string): boolean {
        if (key !== "Escape") return false;
        if (this._box) {
            this._box = null;
            this.host.requestRender();
            return true;
        }
        if (this.host.selection.size) { this.host.select([], "replace"); return true; }
        return false;
    }

    draw(ctx: CanvasRenderingContext2D, v: ScreenView): void {
        const d = this._box;
        if (!d) return;
        const [x0, y0] = toScreen(v, d.start.x, d.start.y);
        const [x1, y1] = toScreen(v, d.now.x, d.now.y);
        drawBox(ctx, x0, y0, x1, y1);
    }

    cancel(): void { this._box = null; }
}

// ------------------------------------------------------------------ edit

/**
 * Reshape and move. The single selected annotation shows its handles; a drag on
 * a handle reshapes, a drag on a selected shape moves the selection, a click on
 * another annotation retargets. The slide does not pan here.
 */
export class EditTool extends PickTool {
    readonly id = "edit";
    cursor = "default";
    private _drag: null | {kind: "move"; start: Pt; base: Map<number, AnnotationRecord>}
        | {kind: "handle"; slot: number; handle: Handle; base: AnnotationRecord} = null;
    private _active: Handle | null = null;

    /** The single editable selected record handles are shown for. */
    private _editTarget(): {slot: number; rec: AnnotationRecord} | null {
        if (this.host.selection.size !== 1) return null;
        const slot = this.host.selection.values().next().value as number;
        if (!this.host.isEditable(slot)) return null;
        const rec = this.host.editing?.get(slot) ?? this.host.recordOf(slot);
        return rec ? {slot, rec} : null;
    }

    get busy(): boolean { return this._drag !== null; }

    onDoubleClick(p: Pt, e?: any): boolean {
        // A text is edited where it stands; anything else cycles through what overlaps.
        const top = this.host.hitAll(p.x, p.y)[0];
        if (top !== undefined && this.host.editText(top)) return true;
        return super.onDoubleClick(p, e);
    }

    onPress(p: Pt, _e: any): boolean {
        const v = this.host.view();
        if (!v) return false;
        const target = this._editTarget();
        if (target) {
            const h = pickHandle(v, handlesOf(target.rec), p);
            if (h) {
                const work = this.host.beginEdit([target.slot]);
                let base = work.get(target.slot)!;
                let handle = h;
                if (h.kind === "mid") {
                    // Insert a vertex after `index` and drag it.
                    const rings = base.rings.map(r => r.slice());
                    rings[h.ring].splice((h.index + 1) * 2, 0, h.x, h.y);
                    base = {...base, rings};
                    work.set(target.slot, base);
                    handle = {kind: "vertex", ring: h.ring, index: h.index + 1, x: h.x, y: h.y};
                }
                this._drag = {kind: "handle", slot: target.slot, handle, base};
                this._active = handle;
                return true;
            }
        }
        const top = this.host.hitAll(p.x, p.y)[0];
        if (top !== undefined && this.host.selection.has(top)) {
            const movable = Array.from(this.host.selection).filter(s => this.host.isEditable(s));
            if (movable.length) {
                const work = this.host.beginEdit(movable);
                this._drag = {kind: "move", start: p, base: new Map(work)};
                return true;
            }
        }
        return false;
    }

    onDrag(p: Pt): void {
        const d = this._drag;
        const work = this.host.editing;
        if (!d || !work) return;
        if (d.kind === "move") {
            const dx = p.x - d.start.x, dy = p.y - d.start.y;
            for (const [slot, rec] of d.base) work.set(slot, translated(rec, dx, dy));
        } else {
            work.set(d.slot, dragHandle(d.base, d.handle, p));
            this._active = {...d.handle, x: p.x, y: p.y};
        }
        this.host.editChanged();
    }

    onRelease(): void {
        const d = this._drag;
        this._drag = null;
        this._active = null;
        if (d) this.host.commitEdit();
    }

    onClick(p: Pt, e: any): boolean {
        const v = this.host.view();
        const mods = modsOf(e);
        const target = this._editTarget();
        if (v && target && mods.alt) {
            const h = pickHandle(v, handlesOf(target.rec), p);
            if (h && h.kind === "vertex") {
                const r = target.rec.rings[h.ring];
                if (canRemoveVertex(target.rec.type, r.length >> 1)) {
                    const rings = target.rec.rings.map(x => x.slice());
                    rings[h.ring].splice(h.index * 2, 2);
                    this.host.replaceGeometry(target.slot, {type: target.rec.type, rings, params: target.rec.params});
                }
                return true;
            }
        }
        return this.pick(p, mods);
    }

    onMove(p: Pt | null): void {
        if (this._drag) return;
        if (!p) { this.host.setHover(-1); this.host.setCursor(this.cursor); return; }
        const v = this.host.view();
        const target = this._editTarget();
        if (v && target && pickHandle(v, handlesOf(target.rec), p)) {
            this.host.setCursor("crosshair");
            this.host.setHover(-1);
            return;
        }
        const top = this.host.hitAll(p.x, p.y)[0];
        this.host.setHover(top ?? -1);
        this.host.setCursor(top === undefined ? this.cursor
            : this.host.selection.has(top) && this.host.isEditable(top) ? "move" : "pointer");
    }

    onKey(key: string): boolean {
        if (key !== "Escape") return false;
        if (this._drag) {
            this.host.cancelEdit();
            this._drag = null;
            this._active = null;
            this.host.requestRender();
            return true;
        }
        // Leaving edit keeps the selection; Escape in the select tool clears it.
        return this.host.requestTool("select");
    }

    draw(ctx: CanvasRenderingContext2D, v: ScreenView): void {
        const target = this._editTarget();
        if (target) drawHandles(ctx, v, handlesOf(target.rec), this._active);
    }

    cancel(): void {
        if (this._drag) this.host.cancelEdit();
        this._drag = null;
        this._active = null;
    }
}

// ------------------------------------------------------------------ bulk selection

/** A drag shorter than this (screen pixels) is a click, not a region. */
const MARQUEE_MIN_PX = 5;

/**
 * Select everything lying entirely within a dragged rectangle or a freehand
 * lasso. Ctrl adds to the selection, Alt takes away from it; a plain click
 * picks one annotation as the select tool does.
 */
export class MarqueeTool extends PickTool {
    readonly id: string;
    private _start: Pt | null = null;
    private _now: Pt | null = null;
    private _path: number[] = [];
    private _mode: "replace" | "add" | "remove" = "replace";

    constructor(host: ToolHost, private shape: "rect" | "lasso") {
        super(host);
        this.id = shape === "rect" ? "select-rect" : "select-lasso";
    }

    get busy(): boolean { return this._start !== null; }

    onPress(p: Pt, e: any): boolean {
        const mods = modsOf(e);
        this._mode = mods.alt ? "remove" : mods.ctrl ? "add" : "replace";
        this._start = this._now = p;
        this._path = [p.x, p.y];
        return true;
    }

    onDrag(p: Pt): void {
        if (!this._start) return;
        this._now = p;
        if (this.shape === "lasso") {
            const n = this._path.length;
            const minStep = 3 / this.px();
            if ((p.x - this._path[n - 2]) ** 2 + (p.y - this._path[n - 1]) ** 2 >= minStep * minStep) this._path.push(p.x, p.y);
        }
        this.host.requestRender();
    }

    onRelease(): void {
        const region = this._region();
        this.cancel();
        this.host.requestRender();
        if (region) this.host.selectInRegion(region, this._mode);
    }

    /** The dragged region, or null while it is still too small to be one. */
    private _region(): Region | null {
        if (!this._start || !this._now) return null;
        const path = this.shape === "lasso" ? this._path : [this._start.x, this._start.y, this._now.x, this._now.y];
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (let i = 0; i < path.length; i += 2) {
            if (path[i] < minX) minX = path[i];
            if (path[i] > maxX) maxX = path[i];
            if (path[i + 1] < minY) minY = path[i + 1];
            if (path[i + 1] > maxY) maxY = path[i + 1];
        }
        if (Math.hypot(maxX - minX, maxY - minY) * this.px() < MARQUEE_MIN_PX) return null;
        if (this.shape === "rect") {
            // Upright on screen: under a rotated view that is a tilted rectangle in the image.
            const v = this.host.view();
            if (!v || (v.m[1] === 0 && v.m[2] === 0)) return {minX, minY, maxX, maxY};
            const [sx, sy] = toScreen(v, this._start.x, this._start.y);
            const [ex, ey] = toScreen(v, this._now.x, this._now.y);
            const ring = screenBoxCorners(v, sx, sy, ex - sx, ey - sy);
            let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
            for (let i = 0; i < 8; i += 2) {
                x0 = Math.min(x0, ring[i]); x1 = Math.max(x1, ring[i]);
                y0 = Math.min(y0, ring[i + 1]); y1 = Math.max(y1, ring[i + 1]);
            }
            return {minX: x0, minY: y0, maxX: x1, maxY: y1, ring};
        }
        return path.length >= 6 ? {minX, minY, maxX, maxY, ring: path} : null;
    }

    onMove(p: Pt | null): void {
        if (this._start) return;
        const top = p ? this.host.hitAll(p.x, p.y)[0] : undefined;
        this.host.setHover(top ?? -1);
    }

    onKey(key: string): boolean {
        if (key !== "Escape") return false;
        if (this._start) { this.cancel(); this.host.requestRender(); return true; }
        return this.host.requestTool("select");
    }

    draw(ctx: CanvasRenderingContext2D, v: ScreenView): void {
        if (!this._start || !this._now) return;
        if (this.shape === "lasso") { drawLasso(ctx, v, this._path); return; }
        const [x0, y0] = toScreen(v, this._start.x, this._start.y);
        const [x1, y1] = toScreen(v, this._now.x, this._now.y);
        drawBox(ctx, x0, y0, x1, y1);
    }

    cancel(): void {
        this._start = this._now = null;
        this._path = [];
    }
}

// ------------------------------------------------------------------ creation tools

/** Base of tools that draw a new annotation: adds a preview in the active class colour. */
export abstract class CreateTool extends Tool {
    secondaryGesture: "none" | "preset" | "always" = "preset";
    protected preview(ctx: CanvasRenderingContext2D, v: ScreenView, rec: AnnotationRecord) {
        drawRecord(ctx, v, rec, {
            color: this.host.presetColor(), fillOpacity: this.host.settings.fillOpacity, strokePx: this.host.settings.strokePx,
        });
    }
}

/** Polygon / polyline by clicks, or freehand by press-and-drag. */
export class PathTool extends CreateTool {
    readonly id: string;
    private _pts: number[] = [];
    /** Vertices taken back with undo, newest last. */
    private _undone: number[] = [];
    private _cursor: Pt | null = null;
    private _freehand = false;

    constructor(host: ToolHost, private closed: boolean) {
        super(host);
        this.id = closed ? "polygon" : "polyline";
    }

    get busy(): boolean { return this._pts.length > 0; }

    private _min(): number { return this.closed ? 3 : 2; }

    canUndo(): boolean { return !this._freehand && this._pts.length > 0; }
    canRedo(): boolean { return !this._freehand && this._undone.length > 0; }

    undo(): boolean {
        if (!this.canUndo()) return false;
        const y = this._pts.pop()!, x = this._pts.pop()!;
        this._undone.push(x, y);
        this.host.requestRender();
        return true;
    }

    redo(): boolean {
        if (!this.canRedo()) return false;
        const y = this._undone.pop()!, x = this._undone.pop()!;
        this._pts.push(x, y);
        this.host.requestRender();
        return true;
    }

    private _finish() {
        const pts = this._pts;
        this._pts = [];
        this._undone = [];
        this._freehand = false;
        if ((pts.length >> 1) >= this._min()) {
            this.host.create({type: this.closed ? Shape.POLYGON : Shape.POLYLINE, rings: [pts]});
        }
        this.host.requestRender();
    }

    onPress(p: Pt): boolean {
        // Only a fresh shape can be drawn freehand; clicks extend a started one.
        if (this._pts.length) return false;
        this._freehand = true;
        this._pts = [p.x, p.y];
        return true;
    }

    onDrag(p: Pt): void {
        if (!this._freehand) return;
        const n = this._pts.length;
        const lx = this._pts[n - 2], ly = this._pts[n - 1];
        const minStep = 3 / this.px();
        if ((p.x - lx) ** 2 + (p.y - ly) ** 2 >= minStep * minStep) this._pts.push(p.x, p.y);
        this._cursor = p;
        this.host.requestRender();
    }

    onRelease(): void {
        if (!this._freehand) return;
        if ((this._pts.length >> 1) >= this._min() + 1) {
            this._finish();
        } else {
            // A press without real movement: it is the first click of a click-drawn shape.
            this._freehand = false;
        }
    }

    onClick(p: Pt): boolean {
        if (this._freehand) return true;
        const v = this.host.view();
        if (this.closed && v && (this._pts.length >> 1) >= 3) {
            const [fx, fy] = toScreen(v, this._pts[0], this._pts[1]);
            const [sx, sy] = toScreen(v, p.x, p.y);
            if ((fx - sx) ** 2 + (fy - sy) ** 2 <= (HANDLE_PX + 3) ** 2) {
                this._finish();
                return true;
            }
        }
        const q = this.host.settings.snapEnabled ? (this.host.snap(p.x, p.y) ?? p) : p;
        if (!this._pts.length || this._pts[this._pts.length - 2] !== q.x || this._pts[this._pts.length - 1] !== q.y) {
            this._pts.push(q.x, q.y);
            this._undone = [];
        }
        this.host.requestRender();
        return true;
    }

    onDoubleClick(): boolean {
        // The second click of the pair already added a vertex: drop it, then finish.
        if ((this._pts.length >> 1) > this._min()) this._pts.length -= 2;
        this._finish();
        return true;
    }

    onMove(p: Pt | null): void {
        this._cursor = p;
        if (this._pts.length) this.host.requestRender();
    }

    onKey(key: string): boolean {
        if (!this._pts.length) return false;
        if (key === "Escape") { this.cancel(); this.host.requestRender(); return true; }
        if (key === "Enter") { this._finish(); return true; }
        if (key === "Backspace") { this.undo(); return true; }
        return false;
    }

    draw(ctx: CanvasRenderingContext2D, v: ScreenView): void {
        if (!this._pts.length) return;
        const pts = this._cursor && !this._freehand ? [...this._pts, this._cursor.x, this._cursor.y] : this._pts;
        this.preview(ctx, v, {type: this.closed && (pts.length >> 1) >= 3 ? Shape.POLYGON : Shape.POLYLINE,
            presetId: "", rings: [pts]});
        drawHandles(ctx, v, [{kind: "vertex", ring: 0, index: 0, x: this._pts[0], y: this._pts[1]}]);
    }

    cancel(): void {
        this._pts = [];
        this._undone = [];
        this._freehand = false;
    }
}

const NO_VIEW: ScreenView = {m: [1, 0, 0, 1, 0, 0], scale: 1, cssW: 0, cssH: 0, dpr: 1};
const DEG = Math.PI / 180;

/**
 * Image corners of a box that is axis-aligned ON SCREEN, from its screen corner
 * (sx, sy) and signed screen extent (w, h), in `rectRing` order: p0, p0+u, p0+u+v,
 * p0+v with v = u turned +90° in image space. Under a rotated view (viewport
 * rotation, a rotated split region) this is a rotated rectangle in the image, so
 * what the user drags stays upright on screen; a mirrored view reverses the turn,
 * so the corners are taken the other way round.
 */
export function screenBoxCorners(v: ScreenView, sx: number, sy: number, w: number, h: number): number[] {
    const x0 = Math.min(sx, sx + w), x1 = Math.max(sx, sx + w);
    const y0 = Math.min(sy, sy + h), y1 = Math.max(sy, sy + h);
    const s = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    const m = v.m;
    const order = m[0] * m[3] - m[1] * m[2] < 0 ? [1, 0, 3, 2] : [0, 1, 2, 3];
    const out: number[] = [];
    for (const i of order) out.push(...toImage(v, s[i][0], s[i][1]));
    return out;
}

/** Press-drag-release shapes: rect, ellipse, line, arrow. Rect and ellipse are upright on screen. */
export class DragShapeTool extends CreateTool {
    private _start: Pt | null = null;
    private _now: Pt | null = null;
    private _square = false;

    /** Registry identity — reassignable (see `Tool.id`); the geometry follows `shape`. */
    id: string;

    constructor(host: ToolHost, readonly shape: "rect" | "ellipse" | "line" | "arrow") {
        super(host);
        this.id = shape;
    }

    get busy(): boolean { return this._start !== null; }

    private _record(): AnnotationRecord | null {
        const a = this._start, b = this._now;
        if (!a || !b) return null;
        // Sized on screen, so a rotated or mirrored view does not tilt the shape.
        const v = this.host.view() ?? NO_VIEW;
        const [sx, sy] = toScreen(v, a.x, a.y);
        const [ex, ey] = toScreen(v, b.x, b.y);
        let w = ex - sx, h = ey - sy;
        if (this._square && (this.shape === "rect" || this.shape === "ellipse")) {
            const m = Math.max(Math.abs(w), Math.abs(h));
            w = Math.sign(w || 1) * m;
            h = Math.sign(h || 1) * m;
        }
        switch (this.shape) {
            case "rect": {
                const ring = screenBoxCorners(v, sx, sy, w, h);
                return {type: Shape.RECT, presetId: "", rings: [ring], params: rectFromCorners(ring)};
            }
            case "ellipse": {
                // The press point is the centre, as in the fabric module: the shape grows around it.
                // Its x radius runs along the screen's x axis, wherever that points in the image.
                const [dx, dy] = toImage(v, sx + 1, sy);
                const angle = Math.atan2(dy - a.y, dx - a.x) / DEG;
                const scale = v.scale || 1;
                const params = {cx: a.x, cy: a.y, rx: Math.abs(w) / scale, ry: Math.abs(h) / scale,
                    angle: Math.abs(angle) < 1e-9 ? 0 : angle};
                return {type: Shape.ELLIPSE, presetId: "", rings: [ellipseRing(params, 64)], params};
            }
            case "line":
                return {type: Shape.LINE, presetId: "", rings: [[a.x, a.y, b.x, b.y]]};
            case "arrow":
                // Rings are tail → head. The head anchors on the press point and the
                // tail trails the cursor, as in the fabric module.
                return {type: Shape.ARROW, presetId: "", rings: [[b.x, b.y, a.x, a.y]]};
        }
        return null;
    }

    onPress(p: Pt, e: any): boolean {
        this._start = p;
        this._now = p;
        this._square = modsOf(e).shift;
        return true;
    }

    onDrag(p: Pt, e: any): void {
        this._now = p;
        this._square = modsOf(e).shift;
        this.host.requestRender();
    }

    onRelease(): void {
        const rec = this._record();
        const a = this._start, b = this._now;
        this._start = this._now = null;
        if (!rec || !a || !b) return;
        const v = this.host.view();
        const [ax, ay] = v ? toScreen(v, a.x, a.y) : [a.x, a.y];
        const [bx, by] = v ? toScreen(v, b.x, b.y) : [b.x, b.y];
        if (Math.hypot(bx - ax, by - ay) < 3) { this.host.requestRender(); return; }
        this.host.create(rec);
    }

    onClick(): boolean { return true; }

    onKey(key: string): boolean {
        if (key === "Escape" && this._start) { this.cancel(); this.host.requestRender(); return true; }
        return false;
    }

    draw(ctx: CanvasRenderingContext2D, v: ScreenView): void {
        const rec = this._record();
        if (rec) this.preview(ctx, v, rec);
    }

    cancel(): void { this._start = this._now = null; }
}

export class PointTool extends CreateTool {
    readonly id = "point";
    onClick(p: Pt): boolean {
        this.host.create({type: Shape.POINT, rings: [[p.x, p.y]], params: {x: p.x, y: p.y}});
        return true;
    }
}

export class TextTool extends CreateTool {
    readonly id = "text";
    onClick(p: Pt): boolean {
        // A click on a text edits it instead of stacking another one on top.
        const top = this.host.hitAll(p.x, p.y)[0];
        if (top !== undefined && this.host.editText(top)) return true;
        const fontSize = this.host.settings.textPx / this.px();
        this.host.create({type: Shape.TEXT, rings: [], params: {x: p.x, y: p.y, fontSize, text: this.host.t("defaults.text")}});
        return true;
    }
}

export class AngleTool extends CreateTool {
    readonly id = "angle";
    private _pts: number[] = [];
    private _cursor: Pt | null = null;
    get busy(): boolean { return this._pts.length > 0; }
    onClick(p: Pt): boolean {
        this._pts.push(p.x, p.y);
        this._cursor = p;
        if (this._pts.length === 6) {
            const pts = this._pts;
            this._pts = [];
            this.host.create({type: Shape.ANGLE, rings: [pts]});
        }
        this.host.requestRender();
        return true;
    }
    onDoubleClick(): boolean { return true; }
    onMove(p: Pt | null): void { this._cursor = p; if (this._pts.length) this.host.requestRender(); }
    onKey(key: string): boolean {
        if (key === "Escape" && this._pts.length) { this.cancel(); this.host.requestRender(); return true; }
        return false;
    }
    draw(ctx: CanvasRenderingContext2D, v: ScreenView): void {
        if (!this._pts.length) return;
        const pts = this._cursor ? [...this._pts, this._cursor.x, this._cursor.y] : this._pts;
        // With the third point under the cursor the preview is the angle itself, arc included.
        this.preview(ctx, v, {type: pts.length === 6 ? Shape.ANGLE : Shape.POLYLINE, presetId: "", rings: [pts]});
        // The placed points, so the first click is visible before the cursor moves.
        const placed: Handle[] = [];
        for (let i = 0; i + 1 < this._pts.length; i += 2) {
            placed.push({kind: "vertex", ring: 0, index: i >> 1, x: this._pts[i], y: this._pts[i + 1]});
        }
        drawHandles(ctx, v, placed);
    }
    cancel(): void { this._pts = []; this._cursor = null; }
}

/**
 * Free-form brush; edits the area shape the brush touches where it is pressed,
 * live. `add` paints, `remove` erases, `correct` does both: the left button
 * paints, the right one erases. Painting on empty ground starts a new
 * annotation whatever is selected, so a shape never grows a detached island.
 */
export class BrushTool extends Tool {
    readonly id: string;
    private _active = false;
    /** An erasing stroke pressed beside every shape: it starts on the first one the brush reaches. */
    private _seeking = false;
    private _last: Pt | null = null;
    private _cursor: Pt | null = null;
    private mode: "add" | "remove";

    constructor(host: ToolHost, private readonly kind: "add" | "remove" | "correct") {
        super(host);
        this.id = kind === "add" ? "brush-add" : kind === "remove" ? "brush-remove" : "brush-correct";
        this.mode = kind === "remove" ? "remove" : "add";
        if (kind === "correct") this.secondaryGesture = "always";
    }

    get busy(): boolean { return this._active || this._seeking; }

    /**
     * The area annotation the brush disc touches, a selected one first, else the
     * topmost. With none: -1 when painting (a new annotation), and when erasing
     * the selected one, so an erasing stroke may start beside the shape.
     */
    private _pickTarget(p: Pt, radius: number): number {
        const usable = (s: number) => {
            const r = this.host.recordOf(s);
            return !!r && isAreaCode(r.type) && this.host.isEditable(s);
        };
        const hits = this.host.hitAll(p.x, p.y, radius).filter(usable);
        const selected = hits.find(s => this.host.selection.has(s));
        if (selected !== undefined) return selected;
        if (hits.length) return hits[0];
        if (this.mode === "remove") {
            const sel = Array.from(this.host.selection).filter(usable);
            if (sel.length === 1) return sel[0];
        }
        return -1;
    }

    onPress(p: Pt): boolean {
        if (this.kind === "correct") this.mode = this.host.button === "secondary" ? "remove" : "add";
        const scale = this.px();
        const radius = this.host.settings.brushPx / scale;
        const target = this._pickTarget(p, radius);
        this._last = p;
        this._cursor = p;
        if (target < 0 && this.mode === "remove") {
            this._seeking = true;
            return true;
        }
        if (!this.host.beginBrush(target, radius, this.mode, 1 / scale)) return false;
        this._active = true;
        this.host.extendBrush([p.x, p.y]);
        return true;
    }

    onDrag(p: Pt): void {
        this._cursor = p;
        const last = this._last;
        const scale = this.px();
        const step = 2 / scale;
        if (last && (p.x - last.x) ** 2 + (p.y - last.y) ** 2 >= step * step) {
            if (this._seeking) {
                const radius = this.host.settings.brushPx / scale;
                const target = this._pickTarget(p, radius);
                if (target >= 0 && this.host.beginBrush(target, radius, this.mode, 1 / scale)) {
                    this._seeking = false;
                    this._active = true;
                    // From where the pointer was: the stroke enters the shape, it does not appear inside it.
                    this.host.extendBrush([last.x, last.y, p.x, p.y]);
                }
            } else if (this._active) {
                this.host.extendBrush([p.x, p.y]);
            }
            this._last = p;
        }
        this.host.requestRender();
    }

    onRelease(): void {
        this._seeking = false;
        this._last = null;
        if (!this._active) return;
        this._active = false;
        this.host.endBrush();
    }

    onClick(): boolean { return true; }

    /** Alt or Shift + wheel (or a wheel while the tool's key is held) resizes the brush; a plain wheel still zooms. */
    onWheel(p: Pt, e: any): boolean {
        if (!wheelAdjusts(this.host, e)) return false;
        const dir = wheelDirection(e);
        // Claimed even without a direction, or the slide would zoom under it.
        if (!dir) return true;
        const s = this.host.settings;
        const up = dir > 0;
        this._cursor = p;
        // At least one pixel per step, or rounding would stall small brushes.
        const next = up ? Math.max(s.brushPx + 1, Math.round(s.brushPx * 1.15)) : Math.min(s.brushPx - 1, Math.round(s.brushPx / 1.15));
        s.brushPx = Math.max(2, Math.min(400, next));
        this.host.settingsChanged();
        this.host.requestRender();
        return true;
    }

    onMove(p: Pt | null): void {
        this._cursor = p;
        this.host.requestRender();
    }

    onKey(key: string): boolean {
        if (key === "Escape" && this.busy) { this.cancel(); return true; }
        return false;
    }

    draw(ctx: CanvasRenderingContext2D, v: ScreenView): void {
        const r = this.host.settings.brushPx;
        if (this._cursor) {
            const [sx, sy] = toScreen(v, this._cursor.x, this._cursor.y);
            drawBrush(ctx, sx, sy, r, this.mode === "remove");
        }
    }

    cancel(): void {
        this._last = null;
        this._seeking = false;
        if (!this._active) return;
        this._active = false;
        this.host.cancelBrush();
    }
}

/** Rect params rebuilt from (possibly dragged) corner ring, kept for completeness. */
export function rectParamsOf(rec: AnnotationRecord): RectParams {
    return (rec.params as RectParams) ?? rectFromCorners(rec.rings[0]);
}

const DRAWING_TOOLS: ToolDescriptor[] = [
    {id: "polygon", icon: "ph-polygon", create: h => new PathTool(h, true)},
    {id: "polyline", icon: "ph-line-segments", create: h => new PathTool(h, false)},
    {id: "rect", icon: "ph-rectangle", create: h => new DragShapeTool(h, "rect")},
    {id: "ellipse", icon: "ph-circle", create: h => new DragShapeTool(h, "ellipse")},
    {id: "point", icon: "ph-dot-outline", create: h => new PointTool(h)},
    {id: "line", icon: "ph-line-segment", create: h => new DragShapeTool(h, "line")},
    {id: "arrow", icon: "ph-arrow-up-right", create: h => new DragShapeTool(h, "arrow")},
    {id: "angle", icon: "ph-angle", create: h => new AngleTool(h)},
    {id: "text", icon: "ph-text-t", create: h => new TextTool(h)},
    {id: "brush-add", icon: "ph-paint-brush", create: h => new BrushTool(h, "add")},
    {id: "brush-remove", icon: "ph-eraser", create: h => new BrushTool(h, "remove")},
];

/** The brush size as a control, shared by every brush tool. */
function brushControls({host, refresh}: {host: ToolHost; refresh(): void}): unknown {
    const van = (globalThis as any).van;
    const {label, span, input} = van.tags;
    const s = host.settings;
    return label({class: "flex items-center gap-2 text-xs", title: host.t("tools.brush.radiusHint")},
        span({class: "opacity-70 shrink-0"}, host.t("tools.brush.radius")),
        input({
            type: "number", class: "input input-xs input-bordered w-[5rem]", min: 2, max: 400, step: 1, value: s.brushPx,
            "aria-label": host.t("tools.brush.radius"),
            onchange: (e: any) => {
                const n = Number(e.target.value);
                if (Number.isFinite(n)) s.brushPx = Math.max(2, Math.min(400, Math.round(n)));
                host.settingsChanged();
                host.requestRender();
                refresh();
            },
        }),
        span({class: "opacity-50"}, "px"));
}
for (const d of DRAWING_TOOLS) if (d.id.startsWith("brush-")) d.controls = brushControls;

/** The brush that paints with the left button and erases with the right one. */
export const CORRECTION_BRUSH: ToolDescriptor = {
    id: "brush-correct", icon: "ph-paint-brush-broad", order: 115, create: h => new BrushTool(h, "correct"), controls: brushControls,
};

/**
 * The built-in tools, in toolbar order. Registered by the module like any
 * extension tool. The selection and edit tools sit below 10, so the drawing
 * tools keep the positions (10, 20, …) extensions order themselves against.
 */
export const BUILTIN_TOOLS: ToolDescriptor[] = [
    {id: "select", icon: "ph-cursor", order: 0, readOnly: true, create: h => new SelectTool(h)},
    {id: "select-rect", icon: "ph-selection", order: 2, readOnly: true, create: h => new MarqueeTool(h, "rect")},
    {id: "select-lasso", icon: "ph-lasso", order: 4, readOnly: true, create: h => new MarqueeTool(h, "lasso")},
    {id: "edit", icon: "ph-pencil-simple-line", order: 6, create: h => new EditTool(h)},
    ...DRAWING_TOOLS.map((d, i) => ({...d, order: (i + 1) * 10})),
];

