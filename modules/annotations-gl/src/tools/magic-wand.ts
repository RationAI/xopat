/**
 * Magic wand: press and drag over the image to add what the wand detects to an
 * annotation; drag with the right button (or with Alt) to take it away.
 *
 * Which annotation changes follows the brush: the one the press lands on (a
 * selected one first); a press on empty ground starts a new annotation. While
 * idle, the annotation a press would grow is hovered, so the choice is visible
 * before it is made.
 *
 * Nothing is detected while merely hovering. The viewport is read once per
 * view, at CSS-pixel resolution, and a stroke works on that frozen frame; every
 * seed compares against the average colour of its neighbourhood, and a stroke
 * only ever grows its region. Before it is used, the region is cleaned: a
 * closing merges the many small fills a drag over textured tissue makes, small
 * holes are filled and only the largest piece is kept — one stroke, one
 * outline, never a cloud of crumbs. That outline is then united with — or cut
 * out of — the annotation by the same boolean the brush uses, so holes and undo
 * behave exactly as they do for the brush.
 *
 * Everything is measured in frame cells (about one screen pixel), so the result
 * looks the same at every zoom; finer detail is a matter of zooming in.
 */
import {Tool, modsOf, wheelAdjusts, wheelDirection} from "../tools";
import type {Pt, ToolHost} from "../tools";
import type {ToolDescriptor} from "../tool-registry";
import type {ScreenView} from "../overlay";
import {toImage, toScreen} from "../overlay";
import {isAreaCode} from "../kinds";
import {closeMask, fillSmallHoles, growRegion, largestComponent, maskOutlines, seedsAlong} from "./raster";
import type {Region} from "./raster";

/** Shared by every viewer: tolerance and source layer are properties of the tool, not of one viewport. */
export interface WandOptions {
    /** Per-channel tolerance on the 0–255 scale. */
    threshold: number;
    /** Shader layer the wand reads; null = the first one there is. */
    shaderId: string | null;
    /** Bumped when what the viewport shows changed without the view moving (a visualization switch). */
    epoch: number;
}

export const WAND = {
    MIN_THRESHOLD: 1,
    MAX_THRESHOLD: 100,
    /** Longest side of the analysed frame, in pixels. */
    MAX_SIDE: 1400,
    /** Distance between seeds along a drag, frame pixels. */
    SEED_STEP: 4,
    MAX_FILLS_PER_FRAME: 8,
    /** A fill covering more of the frame than this is a leak, not a region. */
    LEAK_RATIO: 0.6,
    MAX_HOLE_AREA: 400,
    /** Gaps between fills up to twice this many frame pixels are closed. */
    CLOSE_RADIUS: 3,
    /** A cleaned region smaller than this many frame pixels is not a shape. */
    MIN_AREA: 16,
};

interface Snapshot {
    data: Uint8ClampedArray;
    width: number;
    height: number;
    /** The view the frame was read under: every mapping of this stroke goes through it. */
    view: ScreenView;
    key: string;
}

interface Stroke {
    add: boolean;
    points: Pt[];
    seeds: {x: number; y: number}[];
    last: {x: number; y: number} | null;
    lastPoint: Pt | null;
    target: number;
    region: Region | null;
    released: boolean;
    leaked: boolean;
    grown: boolean;
    preview: number[][];
    previewAt: number;
}

/** Shader layers of a viewer, bottom first. */
export function shaderLayers(viewer: any): {id: string; name: string}[] {
    const renderer = viewer?.drawer?.renderer;
    const order: string[] = renderer?.getShaderLayerOrder?.() || [];
    return order.map(id => ({id, name: String(renderer.getShaderLayerConfig?.(id)?.name ?? id)}));
}

export class MagicWandTool extends Tool {
    readonly id = "magic-wand";
    private _snapshot: Snapshot | null = null;
    private _reading: Promise<Snapshot | null> | null = null;
    private _stroke: Stroke | null = null;
    private _pumping = false;

    constructor(host: ToolHost, private readonly options: WandOptions) {
        super(host);
        // The right button removes, whether or not a class is bound to it.
        this.secondaryGesture = "always";
    }

    get busy(): boolean { return this._stroke !== null; }

    private _shader(): string | null {
        const layers = shaderLayers(this.host.viewer);
        if (!layers.length) return null;
        return layers.some(l => l.id === this.options.shaderId) ? this.options.shaderId : layers[0].id;
    }

    private _key(v: ScreenView, shader: string): string {
        return `${v.m.join(",")}|${v.cssW}x${v.cssH}|${shader}|${this.options.epoch}`;
    }

    /** The frozen frame of the current view; read once and kept until the view or its content changes. */
    private async _ensureSnapshot(): Promise<Snapshot | null> {
        const view = this.host.view();
        const shader = this._shader();
        if (!view || !shader) return null;
        const key = this._key(view, shader);
        if (this._snapshot?.key === key) return this._snapshot;
        if (this._reading) return this._reading;
        // CSS-pixel resolution, capped: averages out per-pixel noise, makes the
        // result independent of the device pixel ratio and bounds the cost of a fill.
        const scale = Math.min(1, WAND.MAX_SIDE / Math.max(view.cssW, view.cssH));
        const width = Math.max(1, Math.round(view.cssW * scale)), height = Math.max(1, Math.round(view.cssH * scale));
        this._reading = this.host.readViewport({layers: {shaderIds: [shader]}, transparent: true, width, height, maxPixels: width * height})
            .then(out => {
                this._snapshot = {data: out.data, width: out.width, height: out.height, view, key};
                return this._snapshot;
            })
            .catch(() => null)
            .finally(() => { this._reading = null; });
        return this._reading;
    }

    /**
     * The area annotation under `p`, a selected one first. With none: -1 when
     * adding (a new annotation), and when removing the one selected annotation,
     * so a removing stroke may start beside the shape. Selection alone never
     * makes an adding stroke edit a shape it does not start on.
     */
    private _pickTarget(p: Pt, add: boolean): number {
        const editable = (s: number) => {
            const r = this.host.recordOf(s);
            return !!r && isAreaCode(r.type) && this.host.isEditable(s);
        };
        const hits = this.host.hitAll(p.x, p.y).filter(editable);
        const selected = hits.find(s => this.host.selection.has(s));
        if (selected !== undefined) return selected;
        if (hits.length) return hits[0];
        if (!add) {
            const sel = Array.from(this.host.selection).filter(editable);
            if (sel.length === 1) return sel[0];
        }
        return -1;
    }

    /** Idle: hover the annotation a press here would grow; nothing hovered = a new one. */
    onMove(p: Pt | null): void {
        if (this._stroke) return;
        this.host.setHover(p ? this._pickTarget(p, true) : -1);
    }

    onPress(p: Pt, e: any): boolean {
        if (!this._shader()) {
            this.host.notify(this.host.t("tools.wand.noData"));
            return true;
        }
        // A press before the previous stroke was flushed closes that one with what it has.
        if (this._stroke) this._finish(this._stroke, this._snapshot);
        const add = this.host.button === "primary" && !modsOf(e).alt;
        const target = this._pickTarget(p, add);
        this._stroke = {add, points: [p], seeds: [], last: null, lastPoint: null, target, region: null,
            released: false, leaked: false, grown: false, preview: [], previewAt: 0};
        this.host.setHover(target);
        this._schedule();
        return true;
    }

    onDrag(p: Pt): void {
        const s = this._stroke;
        if (!s || s.released) return;
        s.points.push(p);
        this._schedule();
    }

    onRelease(): void {
        const s = this._stroke;
        if (s && !s.released) {
            s.released = true;
            this._schedule();
        }
    }

    // A wand press is never a selection click.
    onClick(): boolean { return true; }
    onDoubleClick(): boolean { return true; }

    /** Alt or Shift + wheel (or a wheel while the tool's key is held) changes the tolerance; a plain wheel still zooms. */
    onWheel(_p: Pt, e: any): boolean {
        if (!wheelAdjusts(this.host, e)) return false;
        const dir = wheelDirection(e);
        if (!dir) return true;
        const o = this.options;
        o.threshold = Math.max(WAND.MIN_THRESHOLD, Math.min(WAND.MAX_THRESHOLD, o.threshold + dir * 3));
        this.host.settingsChanged();
        return true;
    }

    onKey(key: string): boolean {
        if (key !== "Escape" || !this._stroke) return false;
        this.cancel();
        this.host.requestRender();
        return true;
    }

    cancel(): void {
        this._stroke = null;
    }

    private _schedule() {
        if (this._pumping) return;
        this._pumping = true;
        requestAnimationFrame(() => {
            this._pump().finally(() => {
                this._pumping = false;
                const s = this._stroke;
                if (s && (s.points.length || s.seeds.length || s.released)) this._schedule();
            });
        });
    }

    private async _pump() {
        const stroke = this._stroke;
        if (!stroke) return;
        const snapshot = await this._ensureSnapshot();
        if (this._stroke !== stroke) return;
        if (!snapshot) {
            // No frame to work on: nothing can be detected, so the stroke ends.
            this._stroke = null;
            this.host.notify(this.host.t("tools.wand.noData"));
            return;
        }
        const grown = this._grow(stroke, snapshot);
        // A removing stroke that began on empty ground edits the first annotation it reaches.
        const reached = !stroke.add && stroke.target < 0 && !!stroke.lastPoint
            && (stroke.target = this._pickTarget(stroke.lastPoint, false)) >= 0;
        if (reached) this.host.setHover(stroke.target);
        if (grown || reached) {
            if (grown) stroke.grown = true;
            const now = performance.now();
            if (reached || now - stroke.previewAt > 80) {
                stroke.previewAt = now;
                stroke.preview = this._outlines(stroke, snapshot);
            }
            this.host.requestRender();
        }
        if (stroke.released && !stroke.points.length && !stroke.seeds.length) this._finish(stroke, snapshot);
    }

    private _grow(stroke: Stroke, snap: Snapshot): boolean {
        const sx = snap.width / snap.view.cssW, sy = snap.height / snap.view.cssH;
        for (const p of stroke.points) {
            const [cx, cy] = toScreen(snap.view, p.x, p.y);
            const next = {x: Math.floor(cx * sx), y: Math.floor(cy * sy)};
            if (stroke.last) stroke.seeds.push(...seedsAlong(stroke.last, next, WAND.SEED_STEP)); else stroke.seeds.push(next);
            stroke.last = next;
            stroke.lastPoint = p;
        }
        stroke.points.length = 0;
        if (!stroke.region) stroke.region = {data: new Uint8Array(snap.width * snap.height), bounds: null};
        const maxArea = snap.width * snap.height * WAND.LEAK_RATIO;
        let fills = 0, grown = false;
        while (stroke.seeds.length && fills < WAND.MAX_FILLS_PER_FRAME) {
            const seed = stroke.seeds.shift()!;
            const outcome = growRegion(snap, stroke.region, seed.x, seed.y, this.options.threshold, maxArea);
            if (outcome === "none") continue;
            fills++;
            if (outcome === "leak") stroke.leaked = true; else grown = true;
        }
        return grown;
    }

    /**
     * What the stroke has detected, as it will be used: gaps between the fills
     * closed, only the largest piece, its small holes filled. A copy — the raw
     * region stays the set the next fills skip. Null when nothing usable is left.
     */
    private _cleaned(stroke: Stroke, snap: Snapshot): Region | null {
        const region = stroke.region;
        if (!region?.bounds) return null;
        const closed = closeMask({data: region.data, width: snap.width, height: snap.height, bounds: region.bounds}, WAND.CLOSE_RADIUS);
        const main = largestComponent({data: closed.data, width: snap.width, bounds: closed.bounds});
        if (!main || main.area < WAND.MIN_AREA) return null;
        fillSmallHoles({data: main.data, width: snap.width, bounds: main.bounds!}, WAND.MAX_HOLE_AREA);
        return main;
    }

    /** The cleaned region as image-space rings, through the view the frame was read under. */
    private _outlines(stroke: Stroke, snap: Snapshot): number[][] {
        const region = this._cleaned(stroke, snap);
        if (!region) return [];
        const sx = snap.view.cssW / snap.width, sy = snap.view.cssH / snap.height;
        return maskOutlines({w: snap.width, h: snap.height, data: region.data}, (gx, gy) => toImage(snap.view, gx * sx, gy * sy));
    }

    private _finish(stroke: Stroke, snap: Snapshot | null) {
        if (this._stroke === stroke) this._stroke = null;
        this.host.requestRender();
        if (!snap || !stroke.region?.bounds) {
            if (stroke.leaked) this.host.notify(this.host.t("tools.wand.coversViewport"));
            return;
        }
        const rings = this._outlines(stroke, snap);
        if (!rings.length) return;
        let target = stroke.target;
        // A removing stroke that started on nothing edits the annotation it ended on.
        if (target < 0 && !stroke.add && stroke.lastPoint) target = this._pickTarget(stroke.lastPoint, false);
        if (target < 0 && !stroke.add) return;
        this.host.combine(target, rings, stroke.add ? "add" : "remove", 1 / (snap.view.scale || 1));
    }

    draw(ctx: CanvasRenderingContext2D, v: ScreenView): void {
        const s = this._stroke;
        if (!s?.preview.length) return;
        const trace = (rings: number[][]) => {
            ctx.beginPath();
            for (const ring of rings) {
                for (let i = 0; i + 1 < ring.length; i += 2) {
                    const [x, y] = toScreen(v, ring[i], ring[i + 1]);
                    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
                }
                ctx.closePath();
            }
        };
        // Removing shows only what will be taken away: the part inside the annotation it edits.
        const clip = s.add ? null : (s.target >= 0 ? this.host.recordOf(s.target)?.rings : null);
        if (!s.add && !clip?.length) return;
        ctx.save();
        if (clip) {
            trace(clip);
            ctx.clip("evenodd");
        }
        trace(s.preview);
        ctx.globalAlpha = 0.25;
        ctx.fillStyle = s.add ? this.host.presetColor() : "#ff0000";
        ctx.fill("evenodd");
        ctx.globalAlpha = 1;
        ctx.setLineDash([4, 3]);
        ctx.strokeStyle = s.add ? this.host.presetColor() : "#ff0000";
        ctx.stroke();
        ctx.restore();
    }
}

/**
 * @param ns translation namespace of the module
 * @param options shared tolerance and source layer; `epoch` is bumped by the module when a visualization changes
 */
export function magicWandTool(ns: string, options: WandOptions): ToolDescriptor {
    return {
        id: "magic-wand",
        icon: "ph-magic-wand",
        titleKey: `${ns}:tools.wand.title`,
        hintKey: `${ns}:tools.wand.hint`,
        order: 120,
        create: host => new MagicWandTool(host, options),
        controls: ({host, refresh}) => {
            const van = (globalThis as any).van;
            const {div, label, span, input, select, option} = van.tags;
            const layers = shaderLayers(host.viewer);
            const current = layers.some(l => l.id === options.shaderId) ? options.shaderId : layers[0]?.id;
            return div({class: "flex flex-col gap-2"},
                label({class: "flex flex-col gap-1 text-xs"},
                    span({class: "font-medium opacity-70"}, `${host.t("tools.wand.tolerance")}: ${options.threshold}`),
                    input({
                        type: "range", class: "range range-xs range-primary", min: WAND.MIN_THRESHOLD, max: WAND.MAX_THRESHOLD, step: 1,
                        value: options.threshold, title: host.t("tools.wand.toleranceHint"), "aria-label": host.t("tools.wand.tolerance"),
                        onchange: (e: any) => {
                            const n = Number.parseInt(e.target.value, 10);
                            if (Number.isFinite(n)) options.threshold = Math.max(WAND.MIN_THRESHOLD, Math.min(WAND.MAX_THRESHOLD, n));
                            refresh();
                        },
                    })),
                label({class: "flex flex-col gap-1 text-xs"},
                    span({class: "font-medium opacity-70"}, host.t("tools.wand.layer")),
                    // Layer names come from the session: rendered as text.
                    select({class: "select select-bordered select-xs w-full", "aria-label": host.t("tools.wand.layer"),
                            onchange: (e: any) => { options.shaderId = e.target.value || null; options.epoch++; }},
                        layers.length ? layers.map(l => option({value: l.id, selected: l.id === current}, l.name))
                            : option({value: ""}, host.t("tools.wand.noLayers")))));
        },
    };
}
