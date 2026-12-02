/**
 * Screen-space 2D overlay: what is being edited or drawn right now, edit
 * handles, text annotations and measurement labels. Only ever draws a handful of
 * objects — the bulk of the annotations is the GPU layer's job.
 */
import type {AnnotationRecord} from "./types";
import {groupEvenOdd} from "./geometry";
import type {KindHandle} from "./kinds";
import {KINDS} from "./kinds";

export interface ScreenView {
    /** image px → CSS px affine [a, b, c, d, e, f] */
    m: number[];
    /** CSS px per image px */
    scale: number;
    cssW: number;
    cssH: number;
    dpr: number;
}

export function toScreen(v: ScreenView, x: number, y: number): [number, number] {
    const m = v.m;
    return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

export function toImage(v: ScreenView, sx: number, sy: number): [number, number] {
    const [a, b, c, d, e, f] = v.m;
    const det = a * d - b * c || 1;
    const X = sx - e, Y = sy - f;
    return [(d * X - c * Y) / det, (-b * X + a * Y) / det];
}

function tracePath(ctx: CanvasRenderingContext2D, v: ScreenView, r: ArrayLike<number>, closed: boolean) {
    if (r.length < 2) return;
    const [x0, y0] = toScreen(v, r[0], r[1]);
    ctx.moveTo(x0, y0);
    for (let i = 2; i + 1 < r.length; i += 2) {
        const [x, y] = toScreen(v, r[i], r[i + 1]);
        ctx.lineTo(x, y);
    }
    if (closed) ctx.closePath();
}

export interface DrawStyle {
    color: string;
    fillOpacity: number;
    strokePx: number;
    dashed?: boolean;
    selected?: boolean;
}

/** One record as fill + stroke in screen space (edit previews, drawing tools). */
export function drawRecord(ctx: CanvasRenderingContext2D, v: ScreenView, rec: AnnotationRecord, s: DrawStyle) {
    ctx.save();
    ctx.strokeStyle = s.color;
    ctx.fillStyle = s.color;
    ctx.lineWidth = s.strokePx * (s.selected ? 2 : 1);
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    if (s.dashed) ctx.setLineDash([8, 6]);
    const kind = KINDS.get(rec.type);
    const base = kind?.base ?? "path";
    if (base === "marker") {
        const p: any = rec.params ?? {x: rec.rings[0][0], y: rec.rings[0][1]};
        const [x, y] = toScreen(v, p.x, p.y);
        ctx.beginPath();
        ctx.arc(x, y, 6, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = "rgba(255,255,255,0.8)";
        ctx.lineWidth = 2;
        ctx.stroke();
    } else if (base === "text") {
        drawText(ctx, v, rec, s.color);
        if (rec.rings[0]) {
            ctx.setLineDash([4, 4]);
            ctx.lineWidth = 1;
            ctx.beginPath();
            tracePath(ctx, v, rec.rings[0], true);
            ctx.stroke();
        }
    } else if (rec.rings.length) {
        const area = base === "area";
        const rings = kind?.multiRing ? rec.rings : rec.rings.slice(0, 1);
        if (area && s.fillOpacity > 0) {
            ctx.globalAlpha = s.fillOpacity;
            ctx.beginPath();
            const groups = rings.length > 1 ? groupEvenOdd(rings) : [{outer: 0, holes: []}];
            for (const g of groups) {
                tracePath(ctx, v, rings[g.outer], true);
                for (const h of g.holes) tracePath(ctx, v, rings[h], true);
            }
            ctx.fill("evenodd");
            ctx.globalAlpha = 1;
        }
        ctx.beginPath();
        for (const r of rings) tracePath(ctx, v, r, area);
        const extra = kind?.segments ? kind.segments(rings) : [];
        for (let i = 0; i + 3 < extra.length; i += 4) {
            const [x0, y0] = toScreen(v, extra[i], extra[i + 1]);
            const [x1, y1] = toScreen(v, extra[i + 2], extra[i + 3]);
            ctx.moveTo(x0, y0);
            ctx.lineTo(x1, y1);
        }
        ctx.stroke();
    }
    ctx.restore();
}

export function drawText(ctx: CanvasRenderingContext2D, v: ScreenView, rec: AnnotationRecord, color: string) {
    const p: any = rec.params;
    if (!p) return;
    const px = p.fontSize * v.scale;
    if (px < 3) return;
    const [x, y] = toScreen(v, p.x, p.y);
    ctx.save();
    ctx.font = `${Math.min(px, 400)}px sans-serif`;
    ctx.textBaseline = "top";
    ctx.lineWidth = Math.max(2, px / 8);
    ctx.strokeStyle = "rgba(0,0,0,0.6)";
    ctx.fillStyle = color;
    const lines = String(p.text ?? "").split("\n");
    lines.forEach((line, i) => {
        ctx.strokeText(line, x, y + i * px * 1.16);
        ctx.fillText(line, x, y + i * px * 1.16);
    });
    ctx.restore();
}

export type Handle = KindHandle;

export const HANDLE_PX = 6;

export function drawHandles(ctx: CanvasRenderingContext2D, v: ScreenView, handles: Handle[], active?: Handle | null) {
    ctx.save();
    for (const h of handles) {
        const [x, y] = toScreen(v, h.x, h.y);
        const r = h.kind === "mid" ? HANDLE_PX - 2 : HANDLE_PX;
        ctx.beginPath();
        if (h.kind === "rect" || h.kind === "ellipse" || h.kind === "custom") ctx.rect(x - r, y - r, r * 2, r * 2);
        else ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fillStyle = h === active ? "#ffeb3b" : h.kind === "mid" ? "rgba(255,255,255,0.55)" : "#ffffff";
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = "#1e88e5";
        ctx.stroke();
    }
    ctx.restore();
}

export function drawBox(ctx: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number) {
    ctx.save();
    ctx.setLineDash([6, 4]);
    ctx.strokeStyle = "#1e88e5";
    ctx.fillStyle = "rgba(30,136,229,0.08)";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.rect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
    ctx.fill();
    ctx.stroke();
    ctx.restore();
}

/** Outline of a lasso selection in progress; `path` is in image pixels. */
export function drawLasso(ctx: CanvasRenderingContext2D, v: ScreenView, path: ArrayLike<number>) {
    if (path.length < 4) return;
    ctx.save();
    ctx.setLineDash([6, 4]);
    ctx.strokeStyle = "#1e88e5";
    ctx.fillStyle = "rgba(30,136,229,0.08)";
    ctx.lineWidth = 1.5;
    ctx.lineJoin = "round";
    ctx.beginPath();
    tracePath(ctx, v, path, true);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
}

export function drawBrush(ctx: CanvasRenderingContext2D, sx: number, sy: number, r: number, remove: boolean) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(sx, sy, r, 0, Math.PI * 2);
    ctx.strokeStyle = remove ? "#e53935" : "#43a047";
    ctx.lineWidth = 1.5;
    ctx.setLineDash(remove ? [4, 3] : []);
    ctx.stroke();
    ctx.restore();
}

/** Screen-space polyline of brush path (feedback while painting). */
export function drawBrushPath(ctx: CanvasRenderingContext2D, v: ScreenView, path: number[], radiusPx: number, remove: boolean) {
    if (path.length < 2) return;
    ctx.save();
    ctx.globalAlpha = 0.35;
    ctx.strokeStyle = remove ? "#e53935" : "#43a047";
    ctx.lineWidth = radiusPx * 2;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    tracePath(ctx, v, path, false);
    if (path.length === 2) { const [x, y] = toScreen(v, path[0], path[1]); ctx.lineTo(x + 0.01, y); }
    ctx.stroke();
    ctx.restore();
}
